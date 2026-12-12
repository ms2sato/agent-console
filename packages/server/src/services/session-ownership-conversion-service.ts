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
 * Sequence (each numbered step is marked in `run`):
 *   1. pause if running, list the conditional wakeups (read only), compose the handoff
 *   1.5. confirm the session's condition-check process trees have fully terminated;
 *        a surviving child of the previous owner must not go on
 *        to write into the worktree after it is handed to the shared account
 *   2. snapshot the exact previous values (raw rows) and the ids of the rows to move
 *   3. copy (never move) the artifact files to the shared account's directory
 *   4. one transaction: compare-and-set on `created_by`, move rows, write worker fields
 *   5. after commit: delete the old files, cancel the CURRENT wakeup set
 *   6. resume as the shared account
 * A resume failure writes the snapshot back (recorded ids only) and resumes as
 * the previous owner. The agent's conversation is not carried over: terminal agent
 * workers get the fresh-start sentinel, embedded workers a null id.
 */

import type { Kysely } from 'kysely';
import type { AuthMode, ConditionalWakeupInfo, Session } from '@agent-console/shared';
import type { Database } from '../database/schema.js';
import { FRESH_START_SDK_SESSION_ID } from './startup-intent.js';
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
  /** Acquire the shared session-lifecycle exclusion as the conversion holder. False when an ordinary resume (or another conversion) already holds it. */
  acquireLifecycleLock: (sessionId: string) => boolean;
  /** Release the lock this conversion acquired. */
  releaseLifecycleLock: (sessionId: string) => void;
  /**
   * Broadcast the existing `session-paused` event for the session as persisted now. Used when a
   * failed conversion leaves it paused under the shared account, so clients stop showing the
   * personal owner.
   */
  publishPausedSession: (sessionId: string) => Promise<void>;
  /** Memo content of a live or paused session; null when there is none. */
  readMemo: (sessionId: string) => Promise<string | null>;
  conditionalWakeups: {
    listWakeups(sessionId?: string): ConditionalWakeupInfo[];
    // ConditionalWakeupManager.deleteWakeupsBySession is async so it can
    // confirm whole-process-tree termination before returning.
    deleteWakeupsBySession(sessionId: string): Promise<number>;
    /**
     * Awaits every condition-check process tree of this session's
     * in-flight terminations (signalled by `suspendWakeupsBySession`,
     * which `pauseSession` above already triggered as this session's
     * `'conditional-wakeup'` pause participant) and confirms each is
     * actually gone. Vacuously `true` when the session has no wakeups, or
     * none ever ran a check. `false` means at least one tree did not
     * confirm within the bound -- never treated as "confirmed gone".
     */
    confirmNoLiveProcesses(sessionId: string): Promise<boolean>;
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
  /** Wakeups cancelled after the commit (the set actually cancelled, not only the one the handoff names). */
  cancelledWakeups: ConditionalWakeupInfo[];
  /** Always false: a cancelled wakeup is never recreated, not even by a rollback. */
  cancelledWakeupsRestored: false;
  movedArtifactIds: string[];
  movedBookmarkIds: string[];
  /** Artifact rows whose file was missing at copy time (nothing to copy). */
  artifactsWithoutFile: string[];
  /** The worker that received the handoff, or null when the session has no agent worker. */
  handoffWorkerId: string | null;
}

export type ConvertToSharedResult =
  | ({ outcome: 'converted'; session: Session } & ConversionReport)
  | ({
      /**
       * Ownership changed and the session resumed, but the worker that is to receive the handoff did not
       * start. The handoff text stays pending and is delivered when that worker next activates.
       */
      outcome: 'converted-handoff-pending';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /** The resume under the shared account failed; ownership was reverted and the session runs as the previous owner. */
      outcome: 'rolled-back';
      session: Session;
      message: string;
    } & ConversionReport)
  | ({
      /** Ownership was reverted, and the second resume failed too: the session is paused. */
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
  deliverInitialPromptOnActivation: number | null;
}

interface Snapshot {
  session: SessionSnapshot;
  workers: AgentWorkerSnapshot[];
  artifactIds: string[];
  bookmarkIds: string[];
}

/**
 * The worker that receives the handoff: the first-created embedded agent
 * worker when there is one, else the first-created terminal agent worker.
 * `workers` must already be in creation order.
 */
export function selectHandoffRecipient<T extends { id: string; type: 'agent' | 'embedded-agent' }>(
  workers: T[],
): T | null {
  return workers.find((w) => w.type === 'embedded-agent') ?? workers.find((w) => w.type === 'agent') ?? null;
}

export interface HandoffInput {
  convertedByUsername: string;
  convertedAt: Date;
  memo: string | null;
  /** The list read in step 1, before the pause's effect on it matters. */
  wakeups: ConditionalWakeupInfo[];
}

/** The handoff text delivered to the new conversation (spec: "Handoff"). */
export function composeConversionHandoff(input: HandoffInput): string {
  const memo = input.memo !== null && input.memo.trim().length > 0 ? input.memo : '(none left)';
  const wakeups =
    input.wakeups.length === 0
      ? '(none)'
      : input.wakeups
          .map(
            (w) =>
              `- ${w.id} (worker ${w.workerId}, every ${w.intervalSeconds}s${w.timeoutSeconds ? `, timeout ${w.timeoutSeconds}s` : ''}): ` +
              `condition ${JSON.stringify(w.conditionScript)}, on true ${JSON.stringify(w.onTrueMessage)}`,
          )
          .join('\n');
  return [
    'This session was converted from a personal session to a shared session.',
    `Converted by ${input.convertedByUsername} at ${input.convertedAt.toISOString()}.`,
    'It now runs as the shared account of this repository. The previous conversation with the agent is not carried over: you are starting a new conversation, and the memo below is the handoff.',
    '',
    '## Session memo',
    memo,
    '',
    '## Conditional wakeups that were cancelled (they are not restored; recreate any you still need)',
    wakeups,
    '',
    'Known limit: files the previous owner created in the worktree with mode 0600 or 0700 were not changed, so the shared account may not be able to read or write them.',
  ].join('\n');
}

/**
 * The initial prompt after the conversion: if the original prompt was already
 * delivered the handoff replaces it; if it is still pending the handoff goes
 * before it.
 */
export function composeInitialPromptWithHandoff(
  handoff: string,
  originalPrompt: string | null,
  originalDelivered: number | null,
): string {
  const pending = originalDelivered !== 1 && originalPrompt !== null && originalPrompt.trim().length > 0;
  return pending ? `${handoff}\n\n---\n\n${originalPrompt}` : handoff;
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
      throw new SessionConversionConflictError(sessionId, 'an ordinary resume or another conversion of this session is already in progress');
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
    const now = this.deps.now ?? (() => new Date());

    let snapshot: Snapshot | undefined;
    let handoffWorkerId: string | null = null;
    const artifactsWithoutFile: string[] = [];
    const sharedCopies: string[] = [];

    try {
      // Step 1: pause if running, list wakeups (read only), compose the handoff.
      if (wasRunning) {
        const { paused } = await this.deps.pauseSession(sessionId);
        if (!paused) {
          throw new SessionConversionConflictError(sessionId, 'the session could not be paused');
        }
      }
      const memo = await this.deps.readMemo(sessionId);
      const listedWakeups = this.deps.conditionalWakeups.listWakeups(sessionId);
      const handoff = composeConversionHandoff({
        convertedByUsername: caller.username,
        convertedAt: now(),
        memo,
        wakeups: listedWakeups,
      });

      // Step 1.5: confirm every condition-check process tree for this
      // session has fully terminated before doing anything else.
      // Pausing above already signalled them (`suspendWakeupsBySession` is
      // registered as this session's 'conditional-wakeup' PauseParticipant,
      // see `app-context.ts`); this blocks until that signal is confirmed
      // or the bound elapses. If the session was never running (already
      // paused), any earlier in-flight termination has already settled,
      // so this resolves immediately true in the common case -- no
      // behavior change there.
      const treeConfirmed = await this.deps.conditionalWakeups.confirmNoLiveProcesses(sessionId);
      if (!treeConfirmed) {
        return await this.failTerminationNotConfirmed(sessionId, wasRunning);
      }

      // Step 2: snapshot the exact previous values and the ids to move.
      snapshot = await this.readSnapshot(sessionId, previousOwnerId);

      // The shared account needs git's ownership check to pass in the worktree
      // (idempotent). Done before the commit so that an ordinary resume after
      // a stop between the commit and our own resume finds it in place.
      await this.deps.bootstrapSafeDirectory(sharedUsername, session.locationPath);

      // Step 3: copy, never move.
      const copy = this.deps.copyArtifactFileImpl ?? copyArtifactFile;
      for (const artifactId of snapshot.artifactIds) {
        const result = await copy(previousOwnerId, sharedUserId, artifactId);
        if (result === 'source-missing') {
          artifactsWithoutFile.push(artifactId);
        } else {
          sharedCopies.push(artifactId);
        }
      }

      // Step 4: one transaction.
      const recipient = selectHandoffRecipient(snapshot.workers);
      handoffWorkerId = recipient?.id ?? null;
      await this.commit(sessionId, session.repositoryId, previousOwnerId, sharedUserId, caller.id, snapshot, handoff, recipient?.id ?? null);
    } catch (err) {
      return await this.failBeforeCommit(sessionId, wasRunning, err);
    }

    // Step 5: after commit, delete the old files, then cancel the CURRENT wakeup set.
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

    // Step 6: resume as the shared account.
    let resumeError: unknown = null;
    try {
      const resumed = await this.deps.resumeSession(sessionId);
      if (resumed) {
        const recipient = handoffWorkerId === null ? undefined : resumed.session.workers.find((w) => w.id === handoffWorkerId);
        // Pending only while the handoff is still owed: an embedded worker can take it and exit
        // before this session is built, and a delivered prompt is never delivered again.
        if (recipient && 'activated' in recipient && !recipient.activated && resumed.session.initialPromptDelivered !== true) {
          return {
            outcome: 'converted-handoff-pending',
            session: resumed.session,
            message:
              'The ownership change is complete and the session is running, but the worker that receives the handoff did not start. ' +
              'The handoff text is still pending and will be delivered when that worker next activates.',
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
      sharedCopies,
      report,
      resumeFailure: resumeError instanceof Error ? resumeError.message : 'the session could not be resumed',
    });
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

  /**
   * Step 1.5's failure: the process-tree confirmation did not
   * resolve true. Nothing has happened yet at this point -- no snapshot, no
   * artifact copy, no commit -- so this is a SIBLING to `rollback()` (which
   * assumes a DB commit already happened) and `failBeforeCommit()` (which
   * throws instead of returning a result): it does zero DB writes and zero
   * artifact file operations, and always returns one of the two existing
   * `rolled-back` / `rolled-back-paused` outcome members (no new outcome
   * type). `cancelledWakeups` stays empty because nothing was cancelled --
   * cancellation is still the post-commit step (Step 5), unchanged; the
   * wakeup records for this session still exist.
   */
  private async failTerminationNotConfirmed(sessionId: string, wasRunning: boolean): Promise<ConvertToSharedResult> {
    const message =
      'Converting the session failed: the condition-check process tree could not be confirmed terminated in time. ' +
      'No ownership change was made; the session runs as its previous owner.';
    const report: ConversionReport = {
      cancelledWakeups: [],
      cancelledWakeupsRestored: false,
      movedArtifactIds: [],
      movedBookmarkIds: [],
      artifactsWithoutFile: [],
      handoffWorkerId: null,
    };
    if (wasRunning) {
      try {
        const resumed = await this.deps.resumeSession(sessionId);
        if (resumed) {
          return { outcome: 'rolled-back', session: resumed.session, message, ...report };
        }
      } catch (err) {
        logger.error({ sessionId, err }, 'Resume after an unconfirmed process-tree termination failed');
      }
    }
    // wasRunning === false means the session was already paused before this
    // conversion attempt started; it stays exactly as it was.
    return {
      outcome: 'rolled-back-paused',
      message: wasRunning
        ? `${message} The session could not be resumed and is paused.`
        : `${message} The session was already paused and stays paused.`,
      ...report,
    };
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
      .select(['id', 'type', 'created_at', 'sdk_session_id', 'deliver_initial_prompt_on_activation'])
      .execute();
    const workers: AgentWorkerSnapshot[] = workerRows
      .map((w, index) => ({ w, index }))
      .sort((a, b) => (a.w.created_at < b.w.created_at ? -1 : a.w.created_at > b.w.created_at ? 1 : a.index - b.index))
      .map(({ w }) => ({
        id: w.id,
        type: w.type as 'agent' | 'embedded-agent',
        createdAt: w.created_at,
        sdkSessionId: w.sdk_session_id,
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

  /** Step 4. Every database write of the conversion, in one transaction. */
  private async commit(
    sessionId: string,
    repositoryId: string,
    previousOwnerId: string,
    sharedUserId: string,
    convertedById: string,
    snapshot: Snapshot,
    handoff: string,
    recipientWorkerId: string | null,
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

      // The handoff only has a recipient when the session has an agent worker.
      const promptFields =
        recipientWorkerId === null
          ? {}
          : {
              initial_prompt: composeInitialPromptWithHandoff(
                handoff,
                snapshot.session.initialPrompt,
                snapshot.session.initialPromptDelivered,
              ),
              initial_prompt_delivered: 0,
            };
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

      for (const worker of snapshot.workers) {
        await trx
          .updateTable('workers')
          .set({
            // Terminal agent: the sentinel (a null id would render a bare `-c`). Embedded: plain null.
            sdk_session_id: worker.type === 'agent' ? FRESH_START_SDK_SESSION_ID : null,
            deliver_initial_prompt_on_activation: worker.id === recipientWorkerId ? 1 : 0,
          })
          .where('id', '=', worker.id)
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
    sharedCopies: string[];
    report: ConversionReport;
    resumeFailure: string;
  }): Promise<ConvertToSharedResult> {
    const { sessionId, previousOwnerId, sharedUserId, snapshot, sharedCopies, report, resumeFailure } = args;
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
