/**
 * SessionOwnershipConversionService - converts a personal worktree session into
 * a shared-account session (spec: docs/design/shared-orchestrator-session.md,
 * "Converting a Personal Session to a Shared Session").
 *
 * The session id, worktree, TODOs, memo, timers and stored output stay; the
 * owner (`sessions.created_by`) becomes the shared account bound to the
 * session's repository, and the session resumes as that account. Artifacts and
 * bookmarks created by this session move with it; artifact URLs do not change.
 *
 * Preconditions (checked first in `run`, before even pausing):
 *   - ZERO conditional wakeups. A condition-check process tree's cancellation
 *     on the previous owner's behalf is only best-effort; refusing to convert
 *     while any wakeup exists avoids ever needing to prove a process tree is
 *     gone before handing the worktree to the shared account.
 *   - no live `run_process` process: pausing does not stop them, so one would
 *     keep running as the previous owner in a worktree the team can write.
 *   - every terminal agent worker can be carried over at all (it has a stored
 *     conversation id and a continue command that takes one).
 *
 * The conversation of every agent worker is carried over to the shared account
 * (`conversation-carry-over.ts`), or the conversion does not happen.
 *
 * Sequence (each numbered step is marked in `run`):
 *   1. read which conversation each running terminal CLI is in, then pause
 *   2. snapshot the exact previous values (raw rows) and the ids of the rows to move
 *   3. copy each conversation to the shared account and verify it there as that account
 *   4. copy (never move) the artifact files to the shared account's directory
 *   5. one transaction: compare-and-set on `created_by`, move rows, write each worker's conversation id
 *   6. after commit: delete the old artifact files, cancel the CURRENT wakeup set,
 *      queue the completion message for the paused session
 *   7. resume as the shared account, which delivers what was queued
 * A failure before the commit removes what was copied (conversations, artifact
 * files, the `safe.directory` entry), resumes as the previous owner and throws.
 * A failure known to have left the ownership unchanged is a 409 with its reason;
 * a 5xx means it is not known whether the commit happened.
 * A resume failure after the commit writes the snapshot back (recorded ids
 * only), removes the copies and the queued message, and resumes as the previous
 * owner.
 */

import type { Kysely } from 'kysely';
import type { AuthMode, ConditionalWakeupInfo, Session } from '@agent-console/shared';
import type { Database } from '../database/schema.js';
import {
  ConversationCarryOverError,
  ConversationRefusedError,
  type CarriedConversations,
  type CarryOverInput,
  type CarryOverWorker,
  type ClaudeDirectories,
  type LiveConversations,
} from './conversation-carry-over.js';
import type { QueuedConversionMessage } from './conversion-message-queue.js';
import { isFreshStartSdkSessionId } from './startup-intent.js';
import { composeConversionCompleteMessage, composeConversionNotCompletedMessage } from './conversion-prompts.js';
import {
  ApiError,
  ConversionNotCompletedError,
  ForbiddenError,
  NotFoundError,
  SessionAlreadySharedError,
  SessionConversionConflictError,
  ValidationError,
} from '../lib/errors.js';
import { copyArtifactFile, deleteArtifactFile } from '../lib/artifact-storage.js';
import { withinBound } from '../lib/within-bound.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('session-ownership-conversion');

/** The slice of a session the authorization checks and the file copy need. */
export interface ConvertibleSessionInfo {
  id: string;
  type: 'worktree' | 'quick';
  createdBy?: string;
  repositoryId?: string;
  locationPath: string;
}

export interface SessionOwnershipConversionDeps {
  db: Kysely<Database>;
  /** Read per call so a test (or a config reload) is honoured. */
  getAuthMode: () => AuthMode;
  sharedAccountRegistry: {
    isSharedUserId(userId: string): boolean;
    getEntry(userId: string): { username: string; resolvable: boolean } | undefined;
  };
  /** `repositories.shared_account_user_id` of the repository (undefined: no such repository). */
  getBoundSharedAccountUserId: (repositoryId: string) => Promise<string | null | undefined>;
  /** Live or paused session, or null. */
  findSession: (sessionId: string) => Promise<ConvertibleSessionInfo | null>;
  isSessionLive: (sessionId: string) => boolean;
  /** The conversion reads which conversation each CLI is in by itself, so its pauses ask nothing. */
  pauseSession: (sessionId: string, options?: { askCurrentConversation: false }) => Promise<{ paused: boolean }>;
  /**
   * Resume as the "continuation" the conversion itself acquired the shared
   * session-lifecycle lock for (step 6). In production this is wired to a
   * resume that BYPASSES the ordinary resume's lock guard --
   * the conversion already holds the lock for its whole run, so routing this
   * call through the ordinary guarded resume would reject it as "busy" on
   * the lock the conversion itself holds.
   */
  resumeSession: (sessionId: string) => Promise<{ session: Session } | null>;
  /** Acquire the shared session-lifecycle exclusion as the conversion holder. False when an ordinary resume, a deletion or another conversion already holds it. */
  acquireLifecycleLock: (sessionId: string) => boolean;
  /** Release the lock this conversion acquired. */
  releaseLifecycleLock: (sessionId: string) => void;
  /**
   * Broadcast the existing `session-paused` event for the session as persisted now. Used when a
   * failed conversion leaves it paused under the shared account, so clients stop showing the
   * personal owner.
   */
  publishPausedSession: (sessionId: string) => Promise<void>;
  /** OS username of the previous owner; null when it cannot be resolved. */
  resolveUsername: (userId: string) => Promise<string | null>;
  /** Why a worker cannot be carried over at all, or null; see `ConversationCarryOver`. */
  findUncarriableReason: (workers: Array<Pick<CarryOverWorker, 'id' | 'type' | 'sdkSessionId' | 'agentId'>>) => string | null;
  /** Root process of an agent worker's running PTY, or null when it has none. */
  getAgentPtyPid: (sessionId: string, workerId: string) => number | null;
  /** Where each side keeps what Claude wrote; throws when that cannot be told. Called before the pause. */
  resolveClaudeDirectories: (input: {
    sessionId: string;
    workers: AgentWorkerSnapshot[];
    fromUsername: string;
    toUsername: string;
    cwd: string;
  }) => Promise<ClaudeDirectories>;
  /** The conversation each running CLI records for itself. Throws when one says it cannot be told. */
  readLiveConversations: (input: {
    workers: Array<{ id: string; ptyPid: number }>;
    username: string;
    cwd: string;
    directories: ClaudeDirectories;
  }) => Promise<LiveConversations>;
  /** Throws unless each running CLI still says what `earlier` holds. The last step before the pause. */
  confirmLiveConversations: (input: {
    sessionId: string;
    workers: Array<{ id: string; ptyPid: number | null }>;
    username: string;
    cwd: string;
    directories: ClaudeDirectories;
    earlier: LiveConversations;
  }) => Promise<void>;
  /** Copy every agent worker's conversation and verify it; see `ConversationCarryOver`. */
  /** Throws when a running or stored conversation cannot be told. Called before the pause. */
  refuseUnresolvableConversations: (input: Pick<CarryOverInput, 'sessionId' | 'workers' | 'fromUsername' | 'cwd' | 'directories'>) => Promise<void>;
  carryOverConversations: (input: CarryOverInput) => Promise<CarriedConversations>;
  /** `run_process` processes of the session that are running or being started. */
  countLiveProcesses: (sessionId: string) => number;
  /**
   * Store a message for a worker of the PAUSED session; the resume delivers it.
   * `discard` removes it again.
   */
  queueAgentMessage: (sessionId: string, workerId: string, content: string) => QueuedConversionMessage;
  /**
   * The worker that was asked to prepare for this conversion, so that a failure
   * tells it; null when none was asked.
   */
  preparedWorkerId: (sessionId: string) => string | null;
  /**
   * A conversion that got past the pause is over, whatever its outcome: the
   * prepare entry is removed. Called after every message has been decided.
   */
  endPrepare: (sessionId: string) => void;
  /**
   * The prepare entry will be removed by this conversion: from now on the session
   * does not show it, so that a resume's frame carries none.
   */
  markPrepareEnding: (sessionId: string) => void;
  /**
   * Bounds of the waits this service makes while the lifecycle lock is held
   * (the carry-over bounds its own processes).
   */
  timeouts?: {
    usernameMs?: number;
    ownershipMs?: number;
    deliveryMs?: number;
  };
  conditionalWakeups: {
    listWakeups(sessionId?: string): ConditionalWakeupInfo[];
    // ConditionalWakeupManager.deleteWakeupsBySession is async so it can
    // confirm whole-process-tree termination before returning.
    deleteWakeupsBySession(sessionId: string): Promise<number>;
  };
  /**
   * Idempotent `safe.directory` entry for `path` in the given OS user's global git config.
   * STRICT: must throw when the entry cannot be established, so the conversion aborts before the commit.
   */
  bootstrapSafeDirectory: (username: string, path: string) => Promise<{ added: boolean }>;
  /** Remove the entry again; only called when `bootstrapSafeDirectory` reported it added it. */
  removeSafeDirectory: (username: string, path: string) => Promise<void>;
  copyArtifactFileImpl?: typeof copyArtifactFile;
  deleteArtifactFileImpl?: typeof deleteArtifactFile;
  now?: () => Date;
}

export interface ConversionCaller {
  id: string;
  username: string;
}

/** Facts every outcome reports, so a caller never has to guess what happened to wakeups or rows. */
interface ConversionReport {
  /** Wakeups cancelled after the commit (the set actually cancelled). */
  cancelledWakeups: ConditionalWakeupInfo[];
  /** Always false: a cancelled wakeup is never recreated, not even by a rollback. */
  cancelledWakeupsRestored: false;
  movedArtifactIds: string[];
  movedBookmarkIds: string[];
  /** Artifact rows whose file was missing at copy time (nothing to copy). */
  artifactsWithoutFile: string[];
  /** The worker the completion message is addressed to, or null when the session has no agent worker. */
  handoffWorkerId: string | null;
}

export type ConvertToSharedResult =
  | ({ outcome: 'converted'; session: Session } & ConversionReport)
  | ({
      /**
       * Ownership changed and the session resumed, but the worker that had no conversation yet, and
       * receives the completion message as its first prompt, did not start.
       */
      outcome: 'converted-handoff-pending';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /** The resume under the shared account failed and ownership was reverted. The session runs as the previous owner. */
      outcome: 'rolled-back';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /** As `rolled-back`, but the session is paused: it could not be resumed. */
      outcome: 'rolled-back-paused';
      message: string;
    } & ConversionReport)
  | ({
      /** The revert itself failed: the session is paused under the SHARED account. */
      outcome: 'rollback-failed';
      message: string;
    } & ConversionReport);

interface SessionSnapshot {
  createdBy: string | null;
  initiatedBy: string | null;
  initialPrompt: string | null;
  initialPromptDelivered: number | null;
}

interface AgentWorkerSnapshot {
  id: string;
  type: 'agent' | 'embedded-agent';
  createdAt: string;
  sdkSessionId: string | null;
  agentId: string | null;
  embeddedAgentId: string | null;
  deliverInitialPromptOnActivation: number | null;
}

interface Snapshot {
  session: SessionSnapshot;
  workers: AgentWorkerSnapshot[];
  artifactIds: string[];
  bookmarkIds: string[];
}

/**
 * A new conversation's first prompt: `message`, followed by the session's
 * original prompt when that is still waiting to be delivered.
 */
function composeInitialPrompt(message: string, originalPrompt: string | null, originalDelivered: number | null): string {
  const pending = originalDelivered !== 1 && originalPrompt !== null && originalPrompt.trim().length > 0;
  return pending ? `${message}\n\n---\n\n${originalPrompt}` : message;
}

/**
 * The worker the conversion's messages are addressed to: the first-created embedded agent
 * worker when there is one, else the first-created terminal agent worker.
 * `workers` must already be in creation order.
 */
export function selectHandoffRecipient<T extends { id: string; type: 'agent' | 'embedded-agent' }>(
  workers: T[],
): T | null {
  return workers.find((w) => w.type === 'embedded-agent') ?? workers.find((w) => w.type === 'agent') ?? null;
}

const USERNAME_TIMEOUT_MS = 10_000;
const OWNERSHIP_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 60_000;

function runningProcessesRefusal(count: number): string {
  return `This session has ${count} running process(es) started with run_process. Stop them before converting.`;
}

/**
 * For a failure that left the ownership unchanged: the caller's mistakes and
 * conflicts (4xx) as they are, anything else as `ConversionNotCompletedError`.
 */
function asNotCompleted(err: unknown): unknown {
  if (err instanceof ApiError && err.statusCode < 500) return err;
  return new ConversionNotCompletedError(err instanceof Error ? err.message : 'unknown error', { cause: err });
}

/** The conversation that was carried for a worker: null when none was, or it starts a new one. */
function carriedConversationId(sdkSessionIds: Map<string, string | null>, workerId: string): string | null {
  const id = sdkSessionIds.get(workerId) ?? null;
  return id === null || isFreshStartSdkSessionId(id) ? null : id;
}

/**
 * The id each worker's row should name when the conversion did not happen: the
 * carried one, else the one read from its running CLI. What was only read never
 * replaces the fresh-start marker.
 */
function idsToKeep(
  workers: AgentWorkerSnapshot[],
  carried: Map<string, string | null> | undefined,
  live: LiveConversations,
): Map<string, string | null> {
  return new Map(
    workers.map((worker) => {
      const read = isFreshStartSdkSessionId(worker.sdkSessionId) ? undefined : live.get(worker.id)?.sessionId;
      return [worker.id, (carried && carriedConversationId(carried, worker.id)) ?? read ?? null];
    }),
  );
}

export class SessionOwnershipConversionService {
  constructor(private readonly deps: SessionOwnershipConversionDeps) {}

  async convert(sessionId: string, caller: ConversionCaller): Promise<ConvertToSharedResult> {
    try {
      return await this.convertExclusively(sessionId, caller);
    } catch (err) {
      if (err instanceof ConversionNotCompletedError) {
        logger.error({ sessionId, err }, 'The session was not converted');
      }
      throw err;
    }
  }

  private async convertExclusively(sessionId: string, caller: ConversionCaller): Promise<ConvertToSharedResult> {
    const target = await this.authorize(sessionId, caller).catch((err: unknown) => {
      throw asNotCompleted(err);
    });

    // One lifecycle exclusion shared with ordinary resume: rejects
    // immediately (no wait) whether the lock is held by another conversion or by
    // an in-flight ordinary resume -- closing the race where an ordinary resume,
    // still reading a personal session inside its resume hook, would otherwise
    // let a conversion commit underneath it. The compare-and-set in `commit`
    // below is a second, DB-level guard that also holds across processes and
    // across service instances; this lock is this process's up-front refusal.
    if (!this.deps.acquireLifecycleLock(sessionId)) {
      throw new SessionConversionConflictError(sessionId, 'a resume, another conversion or a deletion of this session is already in progress');
    }
    const progress = { pastPause: false };
    try {
      const result = await this.run(target, caller, progress);
      // The entry ends with this call, so the session answered must not show it.
      if (progress.pastPause && 'session' in result) {
        return { ...result, session: { ...result.session, prepareForConversion: null } };
      }
      return result;
    } catch (err) {
      if (err instanceof ConversionNotCompletedError) {
        err.runningAsPreviousOwner = await this.runningAsPreviousOwner(sessionId, target.session.createdBy!);
      }
      throw err;
    } finally {
      if (progress.pastPause) this.deps.endPrepare(sessionId);
      this.deps.releaseLifecycleLock(sessionId);
    }
  }

  /**
   * What a prepare refuses: everything `convert` refuses that the agent cannot
   * resolve by preparing (so not wakeups or `run_process`). Also answers which
   * worker the conversion's messages go to.
   */
  async checkPreparable(sessionId: string, caller: ConversionCaller): Promise<{ recipientWorkerId: string | null }> {
    try {
      await this.authorize(sessionId, caller);
      const workers = await this.readAgentWorkers(sessionId);
      this.refuseUncarriable(workers);
      return { recipientWorkerId: selectHandoffRecipient(workers)?.id ?? null };
    } catch (err) {
      throw asNotCompleted(err);
    }
  }

  /** The session, when it exists and `caller` is exactly its owner. */
  async authorizeOwner(sessionId: string, caller: ConversionCaller): Promise<ConvertibleSessionInfo> {
    const session = await this.deps.findSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }
    // Stricter than canOperateSession: the owner alone.
    if (session.createdBy === undefined || session.createdBy !== caller.id) {
      throw new ForbiddenError('Only the session owner can convert it to a shared session');
    }
    return session;
  }

  private refuseUncarriable(workers: AgentWorkerSnapshot[]): void {
    const uncarriable = this.deps.findUncarriableReason(workers);
    if (uncarriable !== null) throw new ConversationRefusedError(uncarriable);
  }

  /** Section "Who may convert": five checks, in this order, the first failure wins. */
  private async authorize(
    sessionId: string,
    caller: ConversionCaller,
  ): Promise<{ session: ConvertibleSessionInfo & { repositoryId: string }; sharedUserId: string; sharedUsername: string }> {
    // 1. AUTH_MODE
    if (this.deps.getAuthMode() !== 'multi-user') {
      throw new ValidationError('Converting a session to a shared session requires multi-user mode');
    }

    // 2. The caller is exactly the session's owner.
    const session = await this.authorizeOwner(sessionId, caller);
    const createdBy = session.createdBy!;

    // 3. Not already shared.
    if (this.deps.sharedAccountRegistry.isSharedUserId(createdBy)) {
      throw new SessionAlreadySharedError(sessionId);
    }

    // 4. A worktree session.
    if (session.type !== 'worktree' || !session.repositoryId) {
      throw new ValidationError('Quick sessions cannot be shared; only a worktree session can be converted');
    }

    // 5. The repository has a bound, resolvable shared account.
    const sharedUserId = await this.deps.getBoundSharedAccountUserId(session.repositoryId);
    if (!sharedUserId) {
      throw new ValidationError('The repository of this session has no shared account bound to it');
    }
    const entry = this.deps.sharedAccountRegistry.getEntry(sharedUserId);
    if (!entry || !entry.resolvable) {
      throw new ValidationError("The repository's shared account is not available (its OS account does not resolve)");
    }

    return {
      session: { ...session, repositoryId: session.repositoryId },
      sharedUserId,
      sharedUsername: entry.username,
    };
  }

  private async run(
    target: { session: ConvertibleSessionInfo & { repositoryId: string }; sharedUserId: string; sharedUsername: string },
    caller: ConversionCaller,
    progress: { pastPause: boolean },
  ): Promise<ConvertToSharedResult> {
    const { session, sharedUserId, sharedUsername } = target;
    const sessionId = session.id;
    const previousOwnerId = session.createdBy!;
    const wasRunning = this.deps.isSessionLive(sessionId);

    const { fromUsername, agentWorkers, readWorkerIds, liveConversations, resolvedSince, directories } = await this.preflight(
      session,
      previousOwnerId,
      sharedUsername,
    ).catch((err: unknown) => {
      throw asNotCompleted(err);
    });

    let snapshot: Snapshot | undefined;
    let carried: CarriedConversations | undefined;
    let recipient: AgentWorkerSnapshot | null = null;
    let freshPrompt: string | null = null;
    let addedSafeDirectory = false;
    const artifactsWithoutFile: string[] = [];
    const sharedCopies: string[] = [];
    /** The subset of `sharedCopies` this run wrote; only these are removed when nothing is converted. */
    const newSharedCopies: string[] = [];
    let commitAttempted = false;

    try {
      // A `/clear` needs a running CLI: nothing started after this is one.
      const resolvedUntil = this.clockMs();
      if (wasRunning) {
        const { paused } = await this.deps.pauseSession(sessionId, { askCurrentConversation: false });
        if (!paused) {
          throw new SessionConversionConflictError(sessionId, 'the session could not be paused');
        }
      }
      progress.pastPause = true;

      // Step 2: snapshot the exact previous values and the ids to move.
      snapshot = await this.readSnapshot(sessionId, previousOwnerId);
      recipient = selectHandoffRecipient(snapshot.workers);
      // Nothing was checked for a worker that appeared since: its conversation would be left behind.
      if (snapshot.workers.some((worker) => !readWorkerIds.has(worker.id))) {
        throw new ConversationCarryOverError('a worker was added while the conversion was starting; retry');
      }

      // Step 3: carry the conversations over. A session with no agent worker has none.
      if (snapshot.workers.length > 0 && fromUsername !== null) {
        carried = await this.deps.carryOverConversations({
          sessionId,
          workers: snapshot.workers.map((worker) => ({
            ...worker,
            liveSessionId: liveConversations.get(worker.id)?.sessionId,
          })),
          fromUsername,
          toUsername: sharedUsername,
          cwd: session.locationPath,
          directories,
          resolvedSince,
          resolvedUntil,
          isOwnedByPreviousOwner: () =>
            withinBound(
              this.isOwnedBy(sessionId, previousOwnerId),
              this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS,
            ),
        });
      }
      // A terminal recipient with no conversation yet gets the message as its first prompt.
      if (recipient?.type === 'agent' && isFreshStartSdkSessionId(carried?.sdkSessionIds.get(recipient.id) ?? null)) {
        freshPrompt = composeInitialPrompt(
          composeConversionCompleteMessage(sharedUsername),
          snapshot.session.initialPrompt,
          snapshot.session.initialPromptDelivered,
        );
      }

      // The shared account needs git's ownership check to pass in the worktree
      // (idempotent). Done before the commit so that an ordinary resume after
      // a stop between the commit and our own resume finds it in place.
      ({ added: addedSafeDirectory } = await this.deps.bootstrapSafeDirectory(sharedUsername, session.locationPath));

      // Step 4: copy, never move.
      const copy = this.deps.copyArtifactFileImpl ?? copyArtifactFile;
      for (const artifactId of snapshot.artifactIds) {
        const result = await copy(previousOwnerId, sharedUserId, artifactId);
        if (result === 'source-missing') {
          artifactsWithoutFile.push(artifactId);
        } else {
          sharedCopies.push(artifactId);
          if (result === 'copied') newSharedCopies.push(artifactId);
        }
      }

      // Step 5: one transaction.
      commitAttempted = true;
      await this.commit({
        sessionId,
        repositoryId: session.repositoryId,
        previousOwnerId,
        sharedUserId,
        convertedById: caller.id,
        snapshot,
        sdkSessionIds: carried?.sdkSessionIds ?? new Map(),
        freshRecipient: freshPrompt === null || recipient === null ? null : { workerId: recipient.id, prompt: freshPrompt },
      });
    } catch (err) {
      // First, and before the session is resumed: what is resumed is what the row says.
      // Past the pause the CLIs are gone: what was carried, else what was read
      // from them, is what each worker's previous owner was in.
      if (progress.pastPause) {
        const ids = idsToKeep(agentWorkers, carried?.sdkSessionIds, liveConversations);
        await this.keepCarriedIds(sessionId, previousOwnerId, agentWorkers, ids);
      }
      // A lost race: the winner copied to the same paths, so what is there may be its own.
      // Unknown counts as owned: leaving copies behind is better than removing a winner's.
      const owned = await withinBound(
        this.isOwnedBy(sessionId, sharedUserId),
        this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS,
      ).catch((ownershipErr: unknown) => {
        logger.warn({ sessionId, err: ownershipErr }, 'Could not check the owner; keeping what was copied');
        return true;
      });
      if (!owned) {
        await carried?.remove();
        await this.deleteCopies(sessionId, sharedUserId, newSharedCopies);
        if (addedSafeDirectory) {
          try {
            await this.deps.removeSafeDirectory(sharedUsername, session.locationPath);
          } catch (removeErr) {
            logger.warn({ sessionId, err: removeErr }, "Failed to remove the shared account's safe.directory entry");
          }
        }
      }
      // A commit that threw while the row no longer names the previous owner
      // (or cannot be read) may have happened.
      const ownershipUnchanged = !(commitAttempted && owned);
      // While still paused, so that the resume delivers it.
      if (progress.pastPause && ownershipUnchanged) {
        await this.queueNotCompletedNotice(sessionId, previousOwnerId, fromUsername);
      }
      // After the notice, which asks who was prepared, and before the resume.
      if (progress.pastPause) this.deps.markPrepareEnding(sessionId);
      try {
        return await this.failBeforeCommit(sessionId, wasRunning, ownershipUnchanged ? asNotCompleted(err) : err);
      } catch (failure) {
        if (progress.pastPause && failure instanceof SessionConversionConflictError) {
          failure.runningAsPreviousOwner = await this.runningAsPreviousOwner(sessionId, previousOwnerId);
        }
        throw failure;
      }
    }

    // Step 6: after commit, delete the old files, then cancel the CURRENT wakeup set.
    await this.deleteCopies(sessionId, previousOwnerId, sharedCopies);
    // The records are removed by the cancellation below; report them as what the
    // cancellation made them, not as the snapshot ('suspended') they were read in.
    const cancelledWakeups = this.deps.conditionalWakeups
      .listWakeups(sessionId)
      .map((wakeup): ConditionalWakeupInfo => ({ ...wakeup, status: 'cancelled' }));
    await this.deps.conditionalWakeups.deleteWakeupsBySession(sessionId);

    const report: ConversionReport = {
      cancelledWakeups,
      cancelledWakeupsRestored: false,
      movedArtifactIds: snapshot.artifactIds,
      movedBookmarkIds: snapshot.bookmarkIds,
      artifactsWithoutFile,
      handoffWorkerId: recipient?.id ?? null,
    };

    // The resume delivers what is stored now.
    const queued =
      recipient !== null && freshPrompt === null
        ? await this.queueMessage(sessionId, recipient.id, composeConversionCompleteMessage(sharedUsername))
        : undefined;

    // The prepare was for this move, so the resume must neither show it nor remind.
    this.deps.markPrepareEnding(sessionId);

    // Step 7: resume as the shared account.
    let resumeError: unknown = null;
    try {
      const resumed = await this.deps.resumeSession(sessionId);
      if (resumed) {
        const started = recipient === null ? undefined : resumed.session.workers.find((w) => w.id === recipient.id);
        // The conversion stands.
        await carried?.keep();
        // Pending only while the prompt is still owed: a delivered prompt is never delivered again.
        if (freshPrompt !== null && started && 'activated' in started && !started.activated && resumed.session.initialPromptDelivered !== true) {
          return {
            outcome: 'converted-handoff-pending',
            session: resumed.session,
            message:
              'The ownership change is complete and the session is running, but the agent that receives the completion message did not start. ' +
              'The message is still pending and will be delivered when that agent next starts.',
            ...report,
          };
        }
        return { outcome: 'converted', session: resumed.session, ...report };
      }
      resumeError = new Error('the session could not be resumed');
    } catch (err) {
      resumeError = err;
    }
    logger.error({ sessionId, err: resumeError }, 'Resume under the shared account failed; reverting ownership');

    return await this.rollback({
      sessionId,
      previousOwnerId,
      sharedUserId,
      snapshot,
      carried,
      queued,
      previousOwnerName: fromUsername,
      sharedCopies,
      newSharedCopies,
      report,
      resumeFailure: resumeError instanceof Error ? resumeError.message : 'the session could not be resumed',
    });
  }

  /** Everything decided while the session is still untouched. */
  private async preflight(
    session: ConvertibleSessionInfo,
    previousOwnerId: string,
    sharedUsername: string,
  ): Promise<{
    fromUsername: string | null;
    /** The agent workers' rows as they were before the pause. */
    agentWorkers: AgentWorkerSnapshot[];
    /** The agent workers the checks here were made for. */
    readWorkerIds: Set<string>;
    /** The one of them the conversion's messages are addressed to. */
    liveConversations: LiveConversations;
    resolvedSince: number;
    directories: ClaudeDirectories;
  }> {
    const sessionId = session.id;

    // Precondition: refuse outright while the session has any conditional
    // wakeup, before pausing or touching anything else. The owner deletes
    // wakeups via `delete_conditional_wakeup` first. Checked here, after
    // and not in `authorize`: a wakeup can be created in the gap between
    // `authorize` resolving the target and the conversion starting, and this
    // check must see the LIVE state at the moment the conversion commits to
    // proceeding.
    const existingWakeups = this.deps.conditionalWakeups.listWakeups(sessionId);
    if (existingWakeups.length > 0) {
      throw new ValidationError(
        `This session has ${existingWakeups.length} conditional wakeup(s). Delete them before converting.`,
      );
    }

    // `run_process` processes survive a pause.
    const liveProcesses = this.deps.countLiveProcesses(sessionId);
    if (liveProcesses > 0) throw new ValidationError(runningProcessesRefusal(liveProcesses));
    const agentWorkers = await this.readAgentWorkers(sessionId);
    this.refuseUncarriable(agentWorkers);

    let fromUsername: string | null = null;
    let lookupError: unknown;
    let liveConversations: LiveConversations = new Map();
    let directories: ClaudeDirectories = {};
    // Step 1: what each running CLI is in can only be read while it runs.
    // Taken before the read.
    let resolvedSince = this.clockMs();
    if (agentWorkers.length > 0) {
      fromUsername = await withinBound(
        this.deps.resolveUsername(previousOwnerId),
        this.deps.timeouts?.usernameMs ?? USERNAME_TIMEOUT_MS,
      ).catch((err: unknown) => {
        lookupError = err;
        return null;
      });
      if (fromUsername === null) {
        throw new ConversationCarryOverError("the previous owner's OS account could not be resolved", { cause: lookupError });
      }
      directories = await this.deps.resolveClaudeDirectories({
        sessionId,
        workers: agentWorkers,
        fromUsername,
        toUsername: sharedUsername,
        cwd: session.locationPath,
      });
      resolvedSince = this.clockMs();
      const running = agentWorkers.flatMap((worker) => {
        const ptyPid = worker.type === 'agent' ? this.deps.getAgentPtyPid(sessionId, worker.id) : null;
        return ptyPid === null ? [] : [{ id: worker.id, ptyPid }];
      });
      if (running.length > 0) {
        liveConversations = await this.deps.readLiveConversations({
          workers: running,
          username: fromUsername,
          cwd: session.locationPath,
          directories,
        });
      }
      await this.deps.refuseUnresolvableConversations({
        sessionId,
        workers: agentWorkers.map((worker) => ({ ...worker, liveSessionId: liveConversations.get(worker.id)?.sessionId })),
        fromUsername,
        cwd: session.locationPath,
        directories,
      });
      // Last, right before the pause: a conversation switched since the first read is refused.
      await this.deps.confirmLiveConversations({
        sessionId,
        workers: agentWorkers.flatMap((worker) =>
          worker.type === 'agent' ? [{ id: worker.id, ptyPid: this.deps.getAgentPtyPid(sessionId, worker.id) }] : [],
        ),
        username: fromUsername,
        cwd: session.locationPath,
        directories,
        earlier: liveConversations,
      });
    }

    const readWorkerIds = new Set(agentWorkers.map((worker) => worker.id));
    return { fromUsername, agentWorkers, readWorkerIds, liveConversations, resolvedSince, directories };
  }

  /** The system clock in production, which the CLI stamps its transcripts from. */
  private clockMs(): number {
    return (this.deps.now ?? (() => new Date()))().getTime();
  }

  /**
   * A failure to store a message must not change what the conversion reports:
   * the database fact already stands. It is not retried.
   */
  private async queueMessage(sessionId: string, workerId: string, content: string): Promise<QueuedConversionMessage | undefined> {
    let message: QueuedConversionMessage | undefined;
    try {
      message = this.deps.queueAgentMessage(sessionId, workerId, content);
      await withinBound(message.stored, this.deliveryMs);
    } catch (err) {
      logger.error(
        { sessionId, workerId, err },
        'Could not queue the conversion message; the agent may continue without being told that its account changed',
      );
      // A write still in flight must not publish later.
      await this.discardMessage(sessionId, message);
    }
    return message;
  }

  private get deliveryMs(): number {
    return this.deps.timeouts?.deliveryMs ?? DELIVERY_TIMEOUT_MS;
  }

  private async discardMessage(sessionId: string, message: QueuedConversionMessage | undefined): Promise<void> {
    if (!message) return;
    try {
      await withinBound(message.discard(), this.deliveryMs);
    } catch (err) {
      logger.warn({ sessionId, err }, 'Failed to discard the queued conversion message');
    }
  }

  /**
   * Tells the agent that was asked to prepare that the move did not complete,
   * only while the session's owner is still the previous one.
   */
  private async queueNotCompletedNotice(
    sessionId: string,
    previousOwnerId: string,
    previousOwnerName: string | null,
  ): Promise<void> {
    const workerId = this.deps.preparedWorkerId(sessionId);
    // No name means the checks saw no agent worker: the prepared one is gone.
    if (workerId === null || previousOwnerName === null) return;
    const stillPrevious = await withinBound(
      this.isOwnedBy(sessionId, previousOwnerId),
      this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS,
    ).catch((err: unknown) => {
      logger.warn({ sessionId, err }, 'Could not check the owner; the agent is not told that the move did not complete');
      return false;
    });
    if (!stillPrevious) return;
    await this.queueMessage(sessionId, workerId, composeConversionNotCompletedMessage(previousOwnerName));
  }

  /** Best effort: a copy left behind is logged, never a reason to fail. */
  private async deleteCopies(sessionId: string, userId: string, artifactIds: string[]): Promise<void> {
    const remove = this.deps.deleteArtifactFileImpl ?? deleteArtifactFile;
    for (const artifactId of artifactIds) {
      try {
        await remove(userId, artifactId);
      } catch (err) {
        logger.warn({ sessionId, userId, artifactId, err }, 'Failed to delete a copy of a moved artifact');
      }
    }
  }

  private async isOwnedBy(sessionId: string, userId: string): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom('sessions')
      .where('id', '=', sessionId)
      .select('created_by')
      .executeTakeFirst();
    return row?.created_by === userId;
  }

  /**
   * Whether the session is running as the previous owner: undefined unless its
   * row is read and still names that owner.
   */
  private async runningAsPreviousOwner(sessionId: string, previousOwnerId: string): Promise<boolean | undefined> {
    const owns = await withinBound(
      this.isOwnedBy(sessionId, previousOwnerId),
      this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS,
    ).catch((err: unknown) => {
      logger.warn({ sessionId, err }, 'Could not check the owner of a session that was not converted');
      return false;
    });
    return owns ? this.deps.isSessionLive(sessionId) : undefined;
  }

  /** A failure before the commit changed no row: resume what we paused, then surface the error. */
  private async failBeforeCommit(sessionId: string, wasRunning: boolean, err: unknown): Promise<never> {
    let resumeNote = '';
    if (wasRunning && !this.deps.isSessionLive(sessionId)) {
      try {
        const resumed = await this.deps.resumeSession(sessionId);
        if (!resumed) resumeNote = 'the session was paused for the conversion and could not be resumed';
      } catch (resumeErr) {
        logger.error({ sessionId, err: resumeErr }, 'Failed to resume the session after a failed conversion');
        resumeNote = 'the session was paused for the conversion and could not be resumed';
      }
    }
    if (resumeNote === '') throw err;
    if (err instanceof SessionConversionConflictError) {
      // The message already names the session and the conflict; a new one would say both again.
      err.message = `${err.message}; ${resumeNote}`;
      throw err;
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    if (err instanceof ConversionNotCompletedError) {
      throw new ConversionNotCompletedError(`${message}; ${resumeNote}`, { cause: err.cause ?? err });
    }
    if (err instanceof ApiError) {
      throw new ApiError(`${message}; ${resumeNote}`, err.statusCode, err.code);
    }
    // The server does not know whether it committed: stays a 5xx.
    throw new Error(`${message}; ${resumeNote}`, { cause: err });
  }

  /** The session's agent workers, in creation order. */
  private async readAgentWorkers(sessionId: string): Promise<AgentWorkerSnapshot[]> {
    const workerRows = await this.deps.db
      .selectFrom('workers')
      .where('session_id', '=', sessionId)
      .where('type', 'in', ['agent', 'embedded-agent'])
      .select([
        'id',
        'type',
        'created_at',
        'sdk_session_id',
        'agent_id',
        'embedded_agent_id',
        'deliver_initial_prompt_on_activation',
      ])
      .execute();
    return workerRows
      .map((w, index) => ({ w, index }))
      .sort((a, b) => (a.w.created_at < b.w.created_at ? -1 : a.w.created_at > b.w.created_at ? 1 : a.index - b.index))
      .map(({ w }) => ({
        id: w.id,
        type: w.type as 'agent' | 'embedded-agent',
        createdAt: w.created_at,
        sdkSessionId: w.sdk_session_id,
        agentId: w.agent_id,
        embeddedAgentId: w.embedded_agent_id,
        deliverInitialPromptOnActivation: w.deliver_initial_prompt_on_activation,
      }));
  }

  /** Step 2. Raw rows, so that a rollback writes back exactly what was there. */
  private async readSnapshot(sessionId: string, previousOwnerId: string): Promise<Snapshot> {
    const { db } = this.deps;
    const row = await db
      .selectFrom('sessions')
      .where('id', '=', sessionId)
      .select(['created_by', 'initiated_by', 'initial_prompt', 'initial_prompt_delivered'])
      .executeTakeFirst();
    if (!row) throw new NotFoundError('Session');
    // The owner changed since the authorization check: someone else converted (or reassigned) it.
    if (row.created_by !== previousOwnerId) {
      throw new SessionConversionConflictError(sessionId, 'the owner changed');
    }

    const workers = await this.readAgentWorkers(sessionId);

    const artifactIds = (
      await db
        .selectFrom('artifacts')
        .where('source_session_id', '=', sessionId)
        .where('user_id', '=', previousOwnerId)
        .select('id')
        .execute()
    ).map((r) => r.id);
    const bookmarkIds = (
      await db
        .selectFrom('bookmarks')
        .where('source_session_id', '=', sessionId)
        .where('user_id', '=', previousOwnerId)
        .select('id')
        .execute()
    ).map((r) => r.id);

    return {
      session: {
        createdBy: row.created_by,
        initiatedBy: row.initiated_by,
        initialPrompt: row.initial_prompt,
        initialPromptDelivered: row.initial_prompt_delivered,
      },
      workers,
      artifactIds,
      bookmarkIds,
    };
  }

  /**
   * Step 5. Every database write of the conversion, in one transaction. The
   * initial prompt is left alone unless the recipient starts a new conversation
   * (`freshRecipient`): a carried conversation is continued, not prompted.
   */
  private async commit(args: {
    sessionId: string;
    repositoryId: string;
    previousOwnerId: string;
    sharedUserId: string;
    convertedById: string;
    snapshot: Snapshot;
    sdkSessionIds: Map<string, string | null>;
    freshRecipient: { workerId: string; prompt: string } | null;
  }): Promise<void> {
    const { sessionId, repositoryId, previousOwnerId, sharedUserId, convertedById, snapshot, sdkSessionIds, freshRecipient } = args;
    const updatedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    await this.deps.db.transaction().execute(async (trx) => {
      // Someone resumed the paused session since step 1: its in-memory owner would no longer match the row.
      if (this.deps.isSessionLive(sessionId)) {
        throw new SessionConversionConflictError(sessionId, 'the session was resumed during the conversion');
      }
      // Another session's caller can start a process for this one while it is paused.
      const liveProcesses = this.deps.countLiveProcesses(sessionId);
      if (liveProcesses > 0) throw new ConversionNotCompletedError(runningProcessesRefusal(liveProcesses));

      // The repository may have been rebound to another account since `authorize`
      // captured the binding; read it inside the transaction, before any write.
      const repositoryRow = await trx
        .selectFrom('repositories')
        .where('id', '=', repositoryId)
        .select('shared_account_user_id')
        .executeTakeFirst();
      if ((repositoryRow?.shared_account_user_id ?? null) !== sharedUserId) {
        throw new SessionConversionConflictError(
          sessionId,
          "the repository's shared account binding changed during the conversion",
        );
      }

      const promptFields =
        freshRecipient === null ? {} : { initial_prompt: freshRecipient.prompt, initial_prompt_delivered: 0 };
      const updated = await trx
        .updateTable('sessions')
        .set({ created_by: sharedUserId, initiated_by: convertedById, updated_at: updatedAt, ...promptFields })
        .where('id', '=', sessionId)
        .where('created_by', '=', previousOwnerId)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) {
        throw new SessionConversionConflictError(sessionId, 'another conversion won');
      }

      if (snapshot.artifactIds.length > 0) {
        await trx
          .updateTable('artifacts')
          .set({ user_id: sharedUserId })
          .where('id', 'in', snapshot.artifactIds)
          .where('user_id', '=', previousOwnerId)
          .where('source_session_id', '=', sessionId)
          .execute();
      }
      if (snapshot.bookmarkIds.length > 0) {
        await trx
          .updateTable('bookmarks')
          .set({ user_id: sharedUserId })
          .where('id', 'in', snapshot.bookmarkIds)
          .where('user_id', '=', previousOwnerId)
          .where('source_session_id', '=', sessionId)
          .execute();
      }

      // Their `request_username` is the previous owner: none may outlive the commit, even across a
      // restart before the post-commit cancellation.
      await trx.deleteFrom('conditional_wakeups').where('session_id', '=', sessionId).execute();

      // The session has one initial prompt: only its new recipient may take it.
      if (freshRecipient !== null) {
        for (const worker of snapshot.workers) {
          await trx
            .updateTable('workers')
            .set({ deliver_initial_prompt_on_activation: worker.id === freshRecipient.workerId ? 1 : 0 })
            .where('id', '=', worker.id)
            .where('session_id', '=', sessionId)
            .execute();
        }
      }

      // The id of the carried conversation: a `/clear` may have moved it past the stored one.
      for (const [workerId, sdkSessionId] of sdkSessionIds) {
        await trx
          .updateTable('workers')
          .set({ sdk_session_id: sdkSessionId })
          .where('id', '=', workerId)
          .where('session_id', '=', sessionId)
          .execute();
      }
    });
  }

  /**
   * Resume failure after the commit: write the snapshot back for exactly the
   * recorded ids (never from a new query), copy the files back BEFORE their
   * rows are reassigned, and resume as the previous owner.
   */
  private async rollback(args: {
    sessionId: string;
    previousOwnerId: string;
    sharedUserId: string;
    snapshot: Snapshot;
    carried: CarriedConversations | undefined;
    queued: QueuedConversionMessage | undefined;
    previousOwnerName: string | null;
    /** Every artifact whose file the shared account holds: copied back to the previous owner. */
    sharedCopies: string[];
    /** The subset this conversion wrote: the only ones removed from the shared account. */
    newSharedCopies: string[];
    report: ConversionReport;
    resumeFailure: string;
  }): Promise<ConvertToSharedResult> {
    const { sessionId, previousOwnerId, sharedUserId, snapshot, carried, queued, sharedCopies, report, resumeFailure } = args;
    const { newSharedCopies } = args;
    const wakeupNote = 'Cancelled conditional wakeups were not restored.';
    const failed = async (reason: string, publish = true): Promise<ConvertToSharedResult> => {
      // The session stays with the shared account, and so do its conversations.
      await carried?.keep();
      if (publish) {
        // The session stays paused under the shared account; tell clients, who still show the previous owner.
        try {
          await this.deps.publishPausedSession(sessionId);
        } catch (err) {
          logger.warn({ sessionId, err }, 'Could not publish the paused session after a failed revert');
        }
      }
      return failedResult(reason);
    };
    const failedResult = (reason: string): ConvertToSharedResult => ({
      outcome: 'rollback-failed',
      message:
        `Converting the session failed (${resumeFailure}) and ownership could NOT be reverted (${reason}). ` +
        `The session is paused and still belongs to the shared account. ${wakeupNote}`,
      ...report,
    });

    try {
      // The failed resume already removed the session from memory; make sure.
      if (this.deps.isSessionLive(sessionId)) {
        const { paused } = await this.deps.pauseSession(sessionId, { askCurrentConversation: false });
        if (!paused) return await failed('the session could not be paused', false);
      }

      const copy = this.deps.copyArtifactFileImpl ?? copyArtifactFile;
      for (const artifactId of sharedCopies) {
        const copied = await copy(sharedUserId, previousOwnerId, artifactId);
        // The copy checks the destination first, so 'source-missing' means the
        // file is at neither path: restoring the row would point it at nothing.
        if (copied === 'source-missing') {
          return await failed(`the file of artifact ${artifactId} exists neither under the shared account nor under the previous owner`);
        }
      }

      await this.restore(sessionId, previousOwnerId, sharedUserId, snapshot, carried?.sdkSessionIds ?? new Map());
    } catch (err) {
      logger.error({ sessionId, err }, 'Reverting the ownership conversion failed');
      return await failed(err instanceof Error ? err.message : 'unknown error');
    }

    // Only now: while the session belongs to the shared account it needs the copies and the message.
    await this.discardMessage(sessionId, queued);
    await carried?.remove();
    await this.deleteCopies(sessionId, sharedUserId, newSharedCopies);
    await this.queueNotCompletedNotice(sessionId, previousOwnerId, args.previousOwnerName);
    this.deps.markPrepareEnding(sessionId);

    try {
      const resumed = await this.deps.resumeSession(sessionId);
      if (resumed) {
        return {
          outcome: 'rolled-back',
          session: resumed.session,
          message:
            `Converting the session failed (${resumeFailure}). Ownership was reverted and the session runs as its previous owner. ${wakeupNote}`,
          ...report,
        };
      }
    } catch (err) {
      logger.error({ sessionId, err }, 'Resume as the previous owner failed after reverting the ownership');
    }
    return {
      outcome: 'rolled-back-paused',
      message:
        `Converting the session failed (${resumeFailure}). Ownership was reverted, but the session could not be resumed and is paused. ${wakeupNote}`,
      ...report,
    };
  }

  /**
   * After a failure before the commit: the conversations were carried over, so
   * which one each worker was in is known, and the resume as the previous owner
   * continues it. Writes only that column, all workers or none, and only where
   * the previous owner still owns the session and the row still holds the id
   * read before the pause. Never throws: the conversion has failed already, for its
   * own reason. A write still running at the bound may commit afterwards, under
   * the same conditions.
   */
  private async keepCarriedIds(
    sessionId: string,
    previousOwnerId: string,
    workers: AgentWorkerSnapshot[],
    sdkSessionIds: Map<string, string | null>,
  ): Promise<void> {
    const moved = workers.flatMap((worker) => {
      const carriedId = carriedConversationId(sdkSessionIds, worker.id);
      return carriedId === null || carriedId === worker.sdkSessionId ? [] : [{ worker, carriedId }];
    });
    if (moved.length === 0) return;
    const write = (): Promise<void> =>
      this.deps.db.transaction().execute(async (trx) => {
        for (const { worker, carriedId } of moved) {
          await trx
            .updateTable('workers')
            .set({ sdk_session_id: carriedId })
            .where('id', '=', worker.id)
            .where('session_id', '=', sessionId)
            // `is`, so that a row read with no id matches.
            .where('sdk_session_id', 'is', worker.sdkSessionId)
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom('sessions')
                  .select('sessions.id')
                  .where('sessions.id', '=', sessionId)
                  .where('sessions.created_by', '=', previousOwnerId),
              ),
            )
            .execute();
        }
      });
    try {
      await withinBound(write(), this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS);
    } catch (err) {
      logger.warn({ sessionId, err }, 'Could not record which conversation the previous owner was in');
    }
  }

  /**
   * Writes the snapshot back, for the recorded ids only. A carried conversation
   * id stays (`sdkSessionIds`, as the commit wrote them): it names the
   * conversation the previous owner was in at the pause, whose transcript is
   * still theirs, as the carry-over only copies.
   */
  private async restore(
    sessionId: string,
    previousOwnerId: string,
    sharedUserId: string,
    snapshot: Snapshot,
    sdkSessionIds: Map<string, string | null>,
  ): Promise<void> {
    const updatedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    await this.deps.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('sessions')
        .set({
          created_by: snapshot.session.createdBy,
          initiated_by: snapshot.session.initiatedBy,
          initial_prompt: snapshot.session.initialPrompt,
          initial_prompt_delivered: snapshot.session.initialPromptDelivered,
          updated_at: updatedAt,
        })
        .where('id', '=', sessionId)
        .where('created_by', '=', sharedUserId)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) {
        throw new Error('the session is no longer owned by the shared account');
      }

      if (snapshot.artifactIds.length > 0) {
        await trx
          .updateTable('artifacts')
          .set({ user_id: previousOwnerId })
          .where('id', 'in', snapshot.artifactIds)
          .where('user_id', '=', sharedUserId)
          .execute();
      }
      if (snapshot.bookmarkIds.length > 0) {
        await trx
          .updateTable('bookmarks')
          .set({ user_id: previousOwnerId })
          .where('id', 'in', snapshot.bookmarkIds)
          .where('user_id', '=', sharedUserId)
          .execute();
      }
      for (const worker of snapshot.workers) {
        await trx
          .updateTable('workers')
          .set({
            sdk_session_id: carriedConversationId(sdkSessionIds, worker.id) ?? worker.sdkSessionId,
            deliver_initial_prompt_on_activation: worker.deliverInitialPromptOnActivation,
          })
          .where('id', '=', worker.id)
          .where('session_id', '=', sessionId)
          .execute();
      }
    });
  }
}
