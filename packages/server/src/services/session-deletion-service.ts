import type { Kysely } from 'kysely';
import type { InternalSession } from './internal-types.js';
import type { Database } from '../database/schema.js';
import type { PersistedSession } from '../repositories/persisted-types.js';
import type { SessionRepository } from '../repositories/index.js';
import type { TodoRepository } from '../repositories/todo-repository.js';
import type { WorkerManager } from './worker-manager.js';
import type { NotificationManager } from './notifications/notification-manager.js';
import type { MessageService } from './message-service.js';
import type { InterSessionMessageService } from './inter-session-message-service.js';
import type { MemoService } from './memo-service.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import type { SessionLifecycleCallbacks } from './session-lifecycle-types.js';
import type { JobQueue } from '../jobs/index.js';
import { JOB_TYPES } from '../jobs/index.js';
import { createLogger } from '../lib/logger.js';
import { SessionInitializationService } from './session-initialization-service.js';
import type { sweepOrphanProcesses } from './orphan-process-sweeper.js';
import type { SessionSaveGate } from './session-save-gate.js';
import { sessionAttentionTodoId } from '@agent-console/shared';
import { DataIntegrityError } from '../database/mappers.js';

const logger = createLogger('session-deletion');

export interface SessionDeletionDeps {
  getSession: (id: string) => InternalSession | undefined;
  setSession: (id: string, session: InternalSession) => void;
  deleteSessionFromMemory: (id: string) => void;
  /** Refuses the session's saves from the moment it leaves memory. */
  saveGate: Pick<SessionSaveGate, 'sealWhenIdle' | 'unseal'>;
  sessionRepository: SessionRepository;
  workerManager: WorkerManager;
  jobQueue: JobQueue | null;
  /**
   * Handle the cleanup-job enqueue and the session row delete share a
   * transaction on. Absent: the two writes run separately, as before.
   */
  db?: Kysely<Database> | null;
  /**
   * Withdraws the deleted session's open session-scoped TODO items in the same
   * transaction as the row delete. Absent: no TODO items are touched.
   */
  todoRepository?: TodoRepository | null;
  notificationManager: NotificationManager | null;
  messageService: MessageService;
  interSessionMessageService: InterSessionMessageService;
  memoService: MemoService;
  /**
   * Deactivate an embedded-agent worker's subprocess. Embedded-agent workers
   * are not PTY-backed, so `workerManager.killWorker` silently no-ops on them
   * (subprocess leak). Both worker-kill loops route them here instead.
   */
  deactivateEmbeddedAgentWorker: (sessionId: string, workerId: string) => Promise<void>;
  /** Drop the notifications kept for the next activation of the session's workers. */
  discardHeldEmbeddedNotifications: (sessionId: string) => void;
  getPathResolverForSession: (session: InternalSession) => SessionDataPathResolver;
  getPathResolverForPersistedSession: (persisted: PersistedSession) => SessionDataPathResolver;
  /** Return the (scope, slug) pair for an in-memory session, or null if orphaned. */
  getSessionScope: (session: InternalSession) => { scope: 'quick' | 'repository'; slug: string | null } | null;
  /** Return the (scope, slug) pair for a persisted session, or null if orphaned. */
  getPersistedSessionScope: (persisted: PersistedSession) => { scope: 'quick' | 'repository'; slug: string | null } | null;
  getSessionLifecycleCallbacks: () => SessionLifecycleCallbacks | undefined;
  getWebSocketCallbacks: () => {
    notifySessionDeleted: (sessionId: string) => void;
    stopWorkerWatching: (sessionId: string, workerId: string) => void;
  } | null;
  getTimerCleanupCallback: () => ((sessionId: string) => void) | undefined;
  /** Removes persisted timer rows that have no in-memory timer. */
  getPersistedTimerCleanupCallback: () => ((sessionId: string) => Promise<void>) | undefined;
  getConditionalWakeupCleanupCallback: () => ((sessionId: string) => Promise<void>) | undefined;
  getProcessCleanupCallback: () => ((sessionId: string) => void) | undefined;
  stopBranchWatching: (sessionId: string) => void;
  /** Resolve the OS user a session's processes run as (same resolver the startup sweep uses). */
  resolveSpawnUsername: (createdBy?: string) => Promise<string>;
  /** Test seam for the orphan-process sweep; defaults to the real one. */
  sweepOrphanProcessesImpl?: typeof sweepOrphanProcesses;
}

export class SessionDeletionService {
  constructor(private readonly deps: SessionDeletionDeps) {}

  /**
   * Kill all workers in a session without deleting the session itself.
   * Used to release directory handles (e.g., cwd) before worktree deletion
   * while keeping the session recoverable if deletion fails.
   */
  async killSessionWorkers(id: string): Promise<void> {
    const session = this.deps.getSession(id);
    if (!session) return;

    // NOTE: Do NOT stop branch watching here. This method keeps the session
    // recoverable — branch tracking should continue for surviving sessions.
    // stopBranchWatching is called in deleteSession() which is the final teardown.

    const killPromises: Promise<void>[] = [];
    for (const worker of session.workers.values()) {
      if (worker.type === 'git-diff' || worker.type === 'file-viewer') {
        // Nothing to tear down here, on purpose: this path also runs when a worktree removal
        // fails recoverably and the session is KEPT for a retry, and a diff or viewer watch
        // must survive that. The subscriptions are released by the final deleteSession() below
        // and by the pause branch.
      } else if (worker.type === 'embedded-agent') {
        killPromises.push(this.deps.deactivateEmbeddedAgentWorker(id, worker.id));
      } else {
        killPromises.push(this.deps.workerManager.killWorker(worker, id));
      }
    }
    await Promise.all(killPromises);
  }

  /**
   * Delete the session row and schedule its output cleanup in ONE transaction,
   * so a failed row delete cannot leave a live session whose output files are
   * already scheduled for deletion. With no job queue or no scope there is
   * nothing to schedule and the row delete runs alone. The transaction body is
   * exactly the statements below: process and filesystem work stays outside it.
   * The queue is woken after commit because an enqueue on a transaction does
   * not emit by itself.
   *
   * Every path that deletes the row also withdraws the session's open
   * session-scoped TODO items (`TodoRepository.withdrawOpenSessionScoped`)
   * and its own recorded attention item, if any (`sessionAttentionTodoId`,
   * `TodoRepository.withdrawOpenById`), in the same transaction wherever
   * one exists, so no open item outlives the session that was its only
   * audience.
   *
   * Without an injected `db` the writes run separately (enqueue first, as
   * before) and a warning says so. In that case the row delete and the TODO
   * withdrawals are three SEPARATE, non-transactional statements with no way
   * to make them atomic; once the row delete has committed, a withdrawal
   * failure must never be treated as "the delete didn't happen" (see
   * `withdrawTodosAfterCommit`).
   */
  private async deleteRowWithCleanupJob(
    id: string,
    scopeInfo: { scope: 'quick' | 'repository'; slug: string | null } | null,
  ): Promise<void> {
    const { jobQueue, db, sessionRepository, todoRepository } = this.deps;
    if (!jobQueue || !scopeInfo) {
      if (db && todoRepository) {
        await db.transaction().execute(async (trx) => {
          await sessionRepository.delete(id, trx);
          await todoRepository.withdrawOpenSessionScoped(id, trx);
          await todoRepository.withdrawOpenById(sessionAttentionTodoId(id), trx);
        });
        return;
      }
      await sessionRepository.delete(id);
      await this.withdrawTodosAfterCommit(id);
      return;
    }
    const payload = { sessionId: id, scope: scopeInfo.scope, slug: scopeInfo.slug };
    if (!db) {
      logger.warn(
        { sessionId: id },
        'No database handle injected; session-outputs cleanup enqueue and session row delete are not atomic',
      );
      await jobQueue.enqueue(JOB_TYPES.CLEANUP_SESSION_OUTPUTS, payload);
      await sessionRepository.delete(id);
      await this.withdrawTodosAfterCommit(id);
      return;
    }
    await db.transaction().execute(async (trx) => {
      await jobQueue.enqueue(JOB_TYPES.CLEANUP_SESSION_OUTPUTS, payload, { executor: trx });
      await sessionRepository.delete(id, trx);
      await todoRepository?.withdrawOpenSessionScoped(id, trx);
      await todoRepository?.withdrawOpenById(sessionAttentionTodoId(id), trx);
    });
    jobQueue.wake();
  }

  /**
   * Withdraw a deleted session's TODO items (its open session-scoped items
   * and its own recorded attention item, if any) AFTER the row delete that
   * made them stale has already committed, outside a transaction. Each
   * withdrawal's failure is logged and swallowed, never rethrown: the row
   * is already gone by this point, so propagating would make
   * `deleteSession`'s catch block call `setSession` and restore an
   * in-memory session whose persisted row no longer exists -- a worse
   * inconsistency than a stray open TODO item. The two withdrawals have
   * different recovery stories once left open this way: `withdrawOpenById`'s
   * target is the session's own global attention item, and
   * `recordSessionsNeedingAttention`'s boot-time sweep withdraws any such
   * item whose session no longer needs one, so a failure here is corrected
   * on the next boot. `withdrawOpenSessionScoped`'s targets are the
   * session's ordinary `scope: 'session'` items; nothing sweeps those, so a
   * failure here leaves them open and attached to the now-deleted session
   * id indefinitely. That is accepted as harmless (the session is gone, so
   * nothing can act on them through the UI or MCP), not as recovered -- see
   * the warning message below, which says so rather than claiming a
   * recovery path that does not exist for this one.
   */
  private async withdrawTodosAfterCommit(id: string): Promise<void> {
    const { todoRepository } = this.deps;
    try {
      await todoRepository?.withdrawOpenSessionScoped(id);
    } catch (err) {
      logger.warn(
        { sessionId: id, err },
        'Failed to withdraw session-scoped TODO items after a committed delete; they will stay open, attached to the deleted session (no sweep recovers this)',
      );
    }
    try {
      await todoRepository?.withdrawOpenById(sessionAttentionTodoId(id));
    } catch (err) {
      logger.warn(
        { sessionId: id, err },
        'Failed to withdraw the attention item after a committed delete; the boot pass will catch it',
      );
    }
  }

  /**
   * Delete a session with atomic rollback.
   * Kills all workers, cleans up related resources, removes from persistence.
   * A failure up to and including the row delete restores the in-memory session
   * and accepts its saves again. Once the row delete has committed the deletion
   * stands: the steps after it are best-effort and their failures are logged.
   */
  async deleteSession(id: string): Promise<boolean> {
    const session = this.deps.getSession(id);
    if (!session) return false;

    // Notify all active Worker WebSocket connections that session is being deleted
    // This must happen BEFORE killing workers so clients receive the notification
    this.deps.getWebSocketCallbacks()?.notifySessionDeleted(id);

    // Stop branch watcher
    this.deps.stopBranchWatching(id);

    // Kill all workers first (before removing from memory)
    const killPromises: Promise<void>[] = [];
    for (const worker of session.workers.values()) {
      if (worker.type === 'git-diff' || worker.type === 'file-viewer') {
        // Close the worker's watch subscriptions (idempotent).
        this.deps.getWebSocketCallbacks()?.stopWorkerWatching(id, worker.id);
      } else if (worker.type === 'embedded-agent') {
        // Tear down the loop subprocess (killWorker no-ops on non-PTY workers).
        killPromises.push(this.deps.deactivateEmbeddedAgentWorker(id, worker.id));
      } else {
        // Kill PTY for agent/terminal workers
        killPromises.push(this.deps.workerManager.killWorker(worker, id));
      }
    }
    await Promise.all(killPromises);

    // Broader net after the tracked kills: reap any process still carrying this
    // session's AGENT_CONSOLE_SESSION_ID marker (run_process descendants and
    // other untracked children). Best-effort: a sweep failure never fails the
    // delete.
    try {
      await SessionInitializationService.sweepSessionProcesses(
        session,
        this.deps.resolveSpawnUsername,
        { sweepImpl: this.deps.sweepOrphanProcessesImpl },
      );
    } catch (err) {
      logger.warn({ sessionId: id, err }, 'Session-deletion process sweep failed (best-effort, continuing)');
    }

    // Verify jobQueue is available before proceeding
    if (!this.deps.jobQueue) {
      throw new Error('JobQueue not available for session cleanup. Ensure SessionManager.create() was called with jobQueue.');
    }

    // Resolve path resolver (may throw for orphaned sessions — handled below
    // via getSessionScope which returns null for orphaned).
    let resolver: SessionDataPathResolver | null;
    try {
      resolver = this.deps.getPathResolverForSession(session);
    } catch {
      resolver = null;
    }

    const scopeInfo = this.deps.getSessionScope(session);

    // Perform all deletion operations atomically
    // If any fail, restore in-memory state to maintain consistency
    try {
      // 2. Clean up notification state (throttle timers, debounce timers)
      this.deps.notificationManager?.cleanupSession(id);

      // 2a. Clean up periodic timers associated with this session
      this.deps.getTimerCleanupCallback()?.(id);

      // 2a1. Clean up conditional wakeups associated with this session
      await this.deps.getConditionalWakeupCleanupCallback()?.(id);

      // 2a2. Clean up interactive processes associated with this session
      this.deps.getProcessCleanupCallback()?.(id);

      // 2b. Clean up inter-worker message history
      this.deps.messageService.clearSession(id);

      // 2c. Clean up inter-session message files
      if (resolver) {
        try {
          await this.deps.interSessionMessageService.deleteSessionMessages(id, resolver);
        } catch (err) {
          logger.warn({ sessionId: id, err }, 'Failed to clean inter-session message files');
        }
      } else {
        logger.warn({ sessionId: id }, 'No resolver; skipping inter-session message cleanup');
      }

      // 2d. Clean up memo file
      if (resolver) {
        try {
          await this.deps.memoService.deleteMemo(id, resolver);
        } catch (err) {
          logger.warn({ sessionId: id, err }, 'Failed to clean memo file');
        }
      } else {
        logger.warn({ sessionId: id }, 'No resolver; skipping memo cleanup');
      }

      // A save is an upsert, so one that commits after the row delete would
      // recreate the row. The seal refuses later saves; waiting for those in
      // flight is required because the connection mutex is not first-in,
      // first-out (R1 in docs/design/session-pause-resume.md).
      await this.deps.saveGate.sealWhenIdle(session, () => {
        // A socket accepted before the deletion can finish opening during the awaited cleanup above, while the
        // session still exists, and start a diff or viewer watch. After the session leaves memory its socket's
        // cleanup cannot find the worker, so release the worker-wide watches once more right before removal
        // (idempotent; the first teardown above stays for sockets that were already open).
        for (const worker of session.workers.values()) {
          if (worker.type === 'git-diff' || worker.type === 'file-viewer') {
            this.deps.getWebSocketCallbacks()?.stopWorkerWatching(id, worker.id);
          }
        }

        // 3. Remove from in-memory map
        this.deps.deleteSessionFromMemory(id);
      }, 'deletion');

      // 4. Delete from persistence (this is the critical operation), together
      // with the cleanup-job enqueue so the output files are only scheduled for
      // deletion if the row delete commits. Skipped when the scope is missing --
      // never fall back to _quick/.
      if (!scopeInfo) {
        logger.warn({ sessionId: id }, 'Session has no valid scope; skipping session-outputs cleanup');
      }
      await this.deleteRowWithCleanupJob(id, scopeInfo);
    } catch (err) {
      // Restore in-memory session if it was removed
      // This ensures UI and server state remain consistent
      this.deps.saveGate.unseal(session);
      this.deps.setSession(id, session);
      logger.error({ sessionId: id, err }, 'Failed to delete session, restored in-memory state');
      throw err;
    }

    // The row is gone: restoring the session from here on would let a save recreate it.
    const bestEffort = (step: string, run: () => void): void => {
      try {
        run();
      } catch (err) {
        logger.error({ sessionId: id, step, err }, 'Step after a committed session delete failed');
      }
    };

    // Only now: a failed delete restores the session, which keeps them.
    bestEffort('discardHeldEmbeddedNotifications', () => this.deps.discardHeldEmbeddedNotifications(id));

    logger.info({ sessionId: id }, 'Session deleted');

    // 5. Only broadcast after the row delete has committed
    bestEffort('onSessionDeleted', () => this.deps.getSessionLifecycleCallbacks()?.onSessionDeleted?.(id));

    return true;
  }

  /**
   * Force delete a session, whether it's in memory, only in persistence
   * (e.g. a paused or orphaned row), or unreadable (a row
   * `SessionRepository.findAll()` skips because hydration throws
   * `DataIntegrityError`). An unreadable row's output, memo and message-file
   * cleanup and its process sweep are skipped (there is no scope, path or
   * owner to resolve them from); the row itself is still deleted.
   * @returns true if session was deleted, false if not found
   */
  async forceDeleteSession(id: string): Promise<boolean> {
    // Try in-memory first (handles active sessions)
    const deleted = await this.deleteSession(id);
    if (deleted) {
      return true;
    }

    // Check persistence for a session not in memory (orphaned, paused, or
    // unreadable). `findById` throws `DataIntegrityError` for a row that
    // cannot be hydrated; that is NOT "not found" -- the row exists, it is
    // just unreadable -- so it is caught and handled as a third case
    // alongside "found" and "not found". Any other error still propagates.
    let persisted: Awaited<ReturnType<typeof this.deps.sessionRepository.findById>>;
    let unreadable = false;
    try {
      persisted = await this.deps.sessionRepository.findById(id);
    } catch (err) {
      if (!(err instanceof DataIntegrityError)) throw err;
      unreadable = true;
      persisted = null;
    }
    if (persisted || unreadable) {
      let resolver: SessionDataPathResolver | null = null;
      let scopeInfo: ReturnType<typeof this.deps.getPersistedSessionScope> = null;
      if (persisted) {
        try {
          resolver = this.deps.getPathResolverForPersistedSession(persisted);
        } catch {
          resolver = null;
        }
        scopeInfo = this.deps.getPersistedSessionScope(persisted);
      } else {
        logger.warn(
          { sessionId: id, method: 'forceDeleteSession' },
          'Session row is unreadable; skipping output and memo cleanup',
        );
      }

      // Cleanup of worker output files (same job as deleteSession), committed
      // together with the row delete.
      if (!this.deps.jobQueue || !scopeInfo) {
        logger.warn(
          {
            sessionId: id,
            method: 'forceDeleteSession',
            skippedJob: JOB_TYPES.CLEANUP_SESSION_OUTPUTS,
            missingJobQueue: !this.deps.jobQueue,
            missingScope: !scopeInfo,
          },
          'Skipping session-outputs cleanup for orphaned session'
        );
      }
      // Unlike deleteSession, the row goes first and the cleanups follow, on
      // purpose: there is no in-memory copy to restore here, so a failed row
      // delete must leave the paused session whole.
      await this.deleteRowWithCleanupJob(id, scopeInfo);
      this.deps.discardHeldEmbeddedNotifications(id);
      await this.cleanUpAfterPersistedDelete(id, persisted, resolver);
      // Clean up memo file
      if (resolver) {
        try {
          await this.deps.memoService.deleteMemo(id, resolver);
        } catch (err) {
          logger.warn({ sessionId: id, err }, 'Failed to clean memo file');
        }
      } else if (persisted) {
        logger.warn({ sessionId: id, method: 'forceDeleteSession' }, 'No resolver; skipping memo cleanup');
      }
      // Broadcast deletion to connected clients
      this.deps.getSessionLifecycleCallbacks()?.onSessionDeleted?.(id);
      logger.info({ sessionId: id }, 'Orphaned session deleted from persistence');
      return true;
    }

    return false;
  }

  /**
   * Release what a session that is not in memory can still own, after its row
   * is gone. Every step is best-effort and independent of the others.
   * `persisted` is null for an unreadable row.
   */
  private async cleanUpAfterPersistedDelete(
    id: string,
    persisted: PersistedSession | null,
    resolver: SessionDataPathResolver | null,
  ): Promise<void> {
    const attempt = async (cleanup: string, run: () => unknown): Promise<void> => {
      try {
        await run();
      } catch (err) {
        logger.warn({ sessionId: id, cleanup, err }, 'Cleanup after session delete failed (continuing)');
      }
    };

    await attempt('processes', () => this.deps.getProcessCleanupCallback()?.(id));
    if (persisted) {
      await attempt('process-sweep', () =>
        SessionInitializationService.sweepSessionProcesses(persisted, this.deps.resolveSpawnUsername, {
          sweepImpl: this.deps.sweepOrphanProcessesImpl,
        }),
      );
    } else {
      logger.warn({ sessionId: id }, 'Session row is unreadable; skipping process sweep');
    }
    await attempt('timers', () => this.deps.getTimerCleanupCallback()?.(id));
    await attempt('persisted-timers', () => this.deps.getPersistedTimerCleanupCallback()?.(id));
    await attempt('conditional-wakeups', () => this.deps.getConditionalWakeupCleanupCallback()?.(id));
    if (resolver) {
      await attempt('message-files', () =>
        this.deps.interSessionMessageService.deleteSessionMessages(id, resolver),
      );
    } else {
      logger.warn({ sessionId: id }, 'No resolver; skipping inter-session message cleanup');
    }
  }
}
