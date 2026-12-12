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
 * Precondition (checked before anything else in `run`, before even pausing):
 *   the session must have ZERO conditional wakeups. A session with any
 *   wakeup refuses the conversion outright -- the owner deletes them via
 *   `delete_conditional_wakeup` first. A condition-check process tree's
 *   cancellation on the previous owner's behalf is only best-effort;
 *   refusing to convert while any wakeup exists avoids ever needing to
 *   prove a process tree is gone before handing the worktree to the shared
 *   account.
 *
 * The conversation of every agent worker is carried over to the shared account
 * (`conversation-carry-over.ts`), or the conversion does not happen.
 *
 * Sequence (each numbered step is marked in `run`):
 *   1. pause if running
 *   2. snapshot the exact previous values (raw rows) and the ids of the rows to move
 *   3. copy each conversation to the shared account and verify it there as that account
 *   4. copy (never move) the artifact files to the shared account's directory
 *   5. one transaction: compare-and-set on `created_by`, move rows, write each worker's conversation id
 *   6. after commit: delete the old artifact files, cancel the CURRENT wakeup set
 *   7. resume as the shared account, then send the recipient the completion message
 * A failure before the commit removes the copied conversations and resumes as
 * the previous owner (`rolled-back` when it is the carry-over that failed). A
 * resume failure after the commit writes the snapshot back (recorded ids only),
 * removes the copies and resumes as the previous owner.
 */

import type { Kysely } from 'kysely';
import type { AuthMode, ConditionalWakeupInfo, Session } from '@agent-console/shared';
import type { Database } from '../database/schema.js';
import {
  ConversationCarryOverError,
  type CarriedConversations,
  type CarryOverInput,
} from './conversation-carry-over.js';
import { CONVERSION_ROLLED_BACK_MESSAGE, composeConversionCompleteMessage } from './conversion-prompts.js';
import {
  ApiError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  SessionAlreadySharedError,
  SessionConversionConflictError,
  ValidationError,
} from '../lib/errors.js';
import { copyArtifactFile, deleteArtifactFile } from '../lib/artifact-storage.js';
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
  pauseSession: (sessionId: string) => Promise<{ paused: boolean }>;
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
  /** Copy every agent worker's conversation and verify it; see `ConversationCarryOver`. */
  carryOverConversations: (input: CarryOverInput) => Promise<CarriedConversations>;
  /**
   * Send an agent worker one message as ordinary follow-up input. Resolves false
   * when the worker is not running and the message is held for its next activation.
   */
  deliverWorkerMessage: (sessionId: string, workerId: string, content: string) => Promise<boolean>;
  /** Whether this conversion's agent was asked to prepare for it (so a rollback must tell it). */
  wasPreparePromptSent: (sessionId: string) => boolean;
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
  bootstrapSafeDirectory: (username: string, path: string) => Promise<void>;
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
       * Ownership changed and the session resumed, but the worker that is to receive the completion
       * message did not start. The message is held for its next activation (lost on a server restart).
       */
      outcome: 'converted-handoff-pending';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /**
       * The conversation could not be carried over (nothing was changed), or the resume under the
       * shared account failed (ownership was reverted). The session runs as the previous owner.
       */
      outcome: 'rolled-back';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /** As `rolled-back`, but the session is paused: it could not be resumed, or was not running. */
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

/** `work`, or a rejection once `ms` has passed. The work itself is not cancelled. */
async function withinBound<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export class SessionOwnershipConversionService {
  constructor(private readonly deps: SessionOwnershipConversionDeps) {}

  async convert(sessionId: string, caller: ConversionCaller): Promise<ConvertToSharedResult> {
    const target = await this.authorize(sessionId, caller);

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
    try {
      return await this.run(target, caller);
    } finally {
      this.deps.releaseLifecycleLock(sessionId);
    }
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

    const session = await this.deps.findSession(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }

    // 2. The caller is exactly the session's owner (stricter than canOperateSession).
    if (session.createdBy === undefined || session.createdBy !== caller.id) {
      throw new ForbiddenError('Only the session owner can convert it to a shared session');
    }

    // 3. Not already shared.
    if (this.deps.sharedAccountRegistry.isSharedUserId(session.createdBy)) {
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
  ): Promise<ConvertToSharedResult> {
    const { session, sharedUserId, sharedUsername } = target;
    const sessionId = session.id;
    const previousOwnerId = session.createdBy!;
    const wasRunning = this.deps.isSessionLive(sessionId);

    // Precondition: refuse outright while the session has any conditional
    // wakeup, before pausing or touching anything else. The owner deletes
    // wakeups via `delete_conditional_wakeup` first. Checked here (inside
    // `run`), not in `authorize`: a wakeup can be created in the gap between
    // `authorize` resolving the target and `run` actually starting, and this
    // check must see the LIVE state at the moment the conversion commits to
    // proceeding.
    const existingWakeups = this.deps.conditionalWakeups.listWakeups(sessionId);
    if (existingWakeups.length > 0) {
      throw new ValidationError(
        `This session has ${existingWakeups.length} conditional wakeup(s). Delete them before converting.`,
      );
    }

    let snapshot: Snapshot | undefined;
    let carried: CarriedConversations | undefined;
    let handoffWorkerId: string | null = null;
    const artifactsWithoutFile: string[] = [];
    const sharedCopies: string[] = [];

    try {
      // Step 1: pause if running.
      if (wasRunning) {
        const { paused } = await this.deps.pauseSession(sessionId);
        if (!paused) {
          throw new SessionConversionConflictError(sessionId, 'the session could not be paused');
        }
      }

      // Step 2: snapshot the exact previous values and the ids to move.
      snapshot = await this.readSnapshot(sessionId, previousOwnerId);
      handoffWorkerId = selectHandoffRecipient(snapshot.workers)?.id ?? null;

      // Step 3: carry the conversations over. A session with no agent worker has none.
      if (snapshot.workers.length > 0) {
        const fromUsername = await withinBound(
          this.deps.resolveUsername(previousOwnerId),
          this.deps.timeouts?.usernameMs ?? USERNAME_TIMEOUT_MS,
        ).catch((err: unknown) => {
          logger.warn({ sessionId, err }, "Looking up the previous owner's OS account failed");
          return null;
        });
        if (fromUsername === null) {
          throw new ConversationCarryOverError("the previous owner's OS account could not be resolved");
        }
        carried = await this.deps.carryOverConversations({
          workers: snapshot.workers,
          fromUsername,
          toUsername: sharedUsername,
          cwd: session.locationPath,
        });
      }

      // The shared account needs git's ownership check to pass in the worktree
      // (idempotent). Done before the commit so that an ordinary resume after
      // a stop between the commit and our own resume finds it in place.
      await this.deps.bootstrapSafeDirectory(sharedUsername, session.locationPath);

      // Step 4: copy, never move.
      const copy = this.deps.copyArtifactFileImpl ?? copyArtifactFile;
      for (const artifactId of snapshot.artifactIds) {
        const result = await copy(previousOwnerId, sharedUserId, artifactId);
        if (result === 'source-missing') {
          artifactsWithoutFile.push(artifactId);
        } else {
          sharedCopies.push(artifactId);
        }
      }

      // Step 5: one transaction.
      await this.commit(
        sessionId,
        session.repositoryId,
        previousOwnerId,
        sharedUserId,
        caller.id,
        snapshot,
        carried?.sdkSessionIds ?? new Map(),
      );
    } catch (err) {
      // A lost race: the winner copied to the same paths, so what is there may be its own.
      if (carried) {
        // Unknown counts as owned: leaving copies behind is better than removing a winner's.
        const owned = await withinBound(
          this.isOwnedBy(sessionId, sharedUserId),
          this.deps.timeouts?.ownershipMs ?? OWNERSHIP_TIMEOUT_MS,
        ).catch((ownershipErr: unknown) => {
          logger.warn({ sessionId, err: ownershipErr }, 'Could not check the owner; keeping the copied conversations');
          return true;
        });
        if (!owned) await carried.remove();
      }
      if (err instanceof ConversationCarryOverError) {
        return await this.rolledBackBeforeCommit(sessionId, wasRunning, handoffWorkerId, err);
      }
      return await this.failBeforeCommit(sessionId, wasRunning, err);
    }

    // Step 6: after commit, delete the old files, then cancel the CURRENT wakeup set.
    const remove = this.deps.deleteArtifactFileImpl ?? deleteArtifactFile;
    for (const artifactId of sharedCopies) {
      try {
        await remove(previousOwnerId, artifactId);
      } catch (err) {
        logger.warn({ sessionId, artifactId, err }, 'Failed to delete the previous owner copy of a moved artifact');
      }
    }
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
      handoffWorkerId,
    };

    // Step 7: resume as the shared account.
    let resumeError: unknown = null;
    try {
      const resumed = await this.deps.resumeSession(sessionId);
      if (resumed) {
        if (
          handoffWorkerId !== null &&
          !(await this.deliverMessage(sessionId, handoffWorkerId, composeConversionCompleteMessage(sharedUsername)))
        ) {
          return {
            outcome: 'converted-handoff-pending',
            session: resumed.session,
            message:
              'The ownership change is complete and the session is running, but the agent that receives the completion message did not start. ' +
              'The message will be sent when it next starts, unless the server restarts first.',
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

    const result = await this.rollback({
      sessionId,
      previousOwnerId,
      sharedUserId,
      snapshot,
      carried,
      sharedCopies,
      report,
      resumeFailure: resumeError instanceof Error ? resumeError.message : 'the session could not be resumed',
    });
    if (result.outcome === 'rolled-back' || result.outcome === 'rolled-back-paused') {
      await this.notifyRolledBack(sessionId, handoffWorkerId);
    }
    return result;
  }

  /** A delivery that fails must not change what the conversion reports: the DB fact already stands. */
  private async deliverMessage(sessionId: string, workerId: string, content: string): Promise<boolean> {
    try {
      // A delivery still starting its worker at the bound goes on by itself.
      return await withinBound(
        this.deps.deliverWorkerMessage(sessionId, workerId, content),
        this.deps.timeouts?.deliveryMs ?? DELIVERY_TIMEOUT_MS,
      );
    } catch (err) {
      logger.warn({ sessionId, workerId, err }, 'Could not send the conversion message to the agent');
      return false;
    }
  }

  private async notifyRolledBack(sessionId: string, workerId: string | null): Promise<void> {
    if (workerId === null || !this.deps.wasPreparePromptSent(sessionId)) return;
    await this.deliverMessage(sessionId, workerId, CONVERSION_ROLLED_BACK_MESSAGE);
  }

  private async isOwnedBy(sessionId: string, userId: string): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom('sessions')
      .where('id', '=', sessionId)
      .select('created_by')
      .executeTakeFirst();
    return row?.created_by === userId;
  }

  /** The conversation could not be carried over: nothing was changed; resume what we paused and say why. */
  private async rolledBackBeforeCommit(
    sessionId: string,
    wasRunning: boolean,
    handoffWorkerId: string | null,
    err: ConversationCarryOverError,
  ): Promise<ConvertToSharedResult> {
    logger.error({ sessionId, err }, 'The conversation could not be carried over; not converting');
    const report: ConversionReport = {
      cancelledWakeups: [],
      cancelledWakeupsRestored: false,
      movedArtifactIds: [],
      movedBookmarkIds: [],
      artifactsWithoutFile: [],
      handoffWorkerId: null,
    };
    const failure = `The conversation could not be carried over (${err.message}). Nothing was converted`;
    let resumed: { session: Session } | null = null;
    if (wasRunning && !this.deps.isSessionLive(sessionId)) {
      try {
        resumed = await this.deps.resumeSession(sessionId);
      } catch (resumeErr) {
        logger.error({ sessionId, err: resumeErr }, 'Failed to resume the session after a failed conversion');
      }
    }
    await this.notifyRolledBack(sessionId, handoffWorkerId);
    if (resumed) {
      return {
        outcome: 'rolled-back',
        session: resumed.session,
        message: `${failure}, and the session runs as its previous owner.`,
        ...report,
      };
    }
    return {
      outcome: 'rolled-back-paused',
      message: wasRunning
        ? `${failure}, but the session could not be resumed and is paused.`
        : `${failure}; the session is paused, as it was before.`,
      ...report,
    };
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
      throw new SessionConversionConflictError(sessionId, `${err.message}; ${resumeNote}`);
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    if (err instanceof ApiError) {
      throw new ApiError(`${message}; ${resumeNote}`, err.statusCode, err.code);
    }
    throw new InternalError(`${message}; ${resumeNote}`);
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

    const workerRows = await db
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
    const workers: AgentWorkerSnapshot[] = workerRows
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

  /** Step 5. Every database write of the conversion, in one transaction. */
  private async commit(
    sessionId: string,
    repositoryId: string,
    previousOwnerId: string,
    sharedUserId: string,
    convertedById: string,
    snapshot: Snapshot,
    sdkSessionIds: Map<string, string | null>,
  ): Promise<void> {
    const updatedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    await this.deps.db.transaction().execute(async (trx) => {
      // Someone resumed the paused session since step 1: its in-memory owner would no longer match the row.
      if (this.deps.isSessionLive(sessionId)) {
        throw new SessionConversionConflictError(sessionId, 'the session was resumed during the conversion');
      }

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

      const updated = await trx
        .updateTable('sessions')
        .set({ created_by: sharedUserId, initiated_by: convertedById, updated_at: updatedAt })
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
    sharedCopies: string[];
    report: ConversionReport;
    resumeFailure: string;
  }): Promise<ConvertToSharedResult> {
    const { sessionId, previousOwnerId, sharedUserId, snapshot, carried, sharedCopies, report, resumeFailure } = args;
    const wakeupNote = 'Cancelled conditional wakeups were not restored.';
    const failed = async (reason: string, publish = true): Promise<ConvertToSharedResult> => {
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
        const { paused } = await this.deps.pauseSession(sessionId);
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

      await this.restore(sessionId, previousOwnerId, sharedUserId, snapshot);
    } catch (err) {
      logger.error({ sessionId, err }, 'Reverting the ownership conversion failed');
      return await failed(err instanceof Error ? err.message : 'unknown error');
    }

    // Only now: while the session belongs to the shared account it needs the copies.
    await carried?.remove();

    const remove = this.deps.deleteArtifactFileImpl ?? deleteArtifactFile;
    for (const artifactId of sharedCopies) {
      try {
        await remove(sharedUserId, artifactId);
      } catch (err) {
        logger.warn({ sessionId, artifactId, err }, 'Failed to delete the shared copy of a reverted artifact');
      }
    }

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

  /** Writes the snapshot back, for the recorded ids only. */
  private async restore(
    sessionId: string,
    previousOwnerId: string,
    sharedUserId: string,
    snapshot: Snapshot,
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
            sdk_session_id: worker.sdkSessionId,
            deliver_initial_prompt_on_activation: worker.deliverInitialPromptOnActivation,
          })
          .where('id', '=', worker.id)
          .where('session_id', '=', sessionId)
          .execute();
      }
    });
  }
}
