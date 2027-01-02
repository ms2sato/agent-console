/**
 * SessionPauseResumeService - Handles pausing and resuming sessions.
 *
 * Responsibilities:
 * - Pause: kill PTY workers, persist paused state, remove from memory
 * - Resume: load from DB, create in-memory session, restore PTY workers with rollback on failure
 * - Concurrency guard to prevent duplicate resume attempts
 */

import type {
  Session,
  PausedSession,
  RunningSession,
  AgentActivityState,
  WorkerActivityInfo,
  HookCommandResult,
} from '@agent-console/shared';
import type { PauseOrigin, PersistedSession } from '../repositories/persisted-types.js';
import type { InternalSession } from './internal-types.js';
import type { InternalAgentWorker, InternalPtyWorker } from './worker-types.js';
import type { SessionRepository } from '../repositories/index.js';
import { nullIfSuperseded, type WorkerManager } from './worker-manager.js';
import type { NotificationManager } from './notifications/notification-manager.js';
import type { SessionLifecycleCallbacks, PauseParticipant } from './session-lifecycle-types.js';
import type { WebSocketCallbacks } from './session-manager.js';
import type { MessageService } from './message-service.js';
import type { SessionSaveGate } from './session-save-gate.js';
import type { UserRepository } from '../repositories/user-repository.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import {
  SessionBusyError,
  SessionFolderUnavailableError,
  SessionOrphanedError,
  SessionStartFailedError,
  ServerStoppingError,
} from '../lib/errors.js';
import { TemplateExpansionError } from '../lib/template.js';
import type { FolderChecker } from '../lib/folder-check.js';
import { createLogger } from '../lib/logger.js';
import { hasUndeliveredInitialPrompt } from './embedded-agent-worker-service.js';
import { resolveStartupIntent } from './startup-intent.js';

const logger = createLogger('session-pause-resume');

/** Result of pausing a session; `pauseCommandResult` is set only when a pause command ran. */
export interface PauseSessionOutcome {
  paused: boolean;
  pauseCommandResult?: HookCommandResult;
}

/** How one pause is carried out. */
export interface PauseOptions {
  /**
   * Whether each agent is asked which conversation it is in before it is stopped;
   * default true. An ownership conversion reads that by itself.
   */
  askCurrentConversation?: boolean;
}

/** A resumed session; `resumeCommandResult` is set only when a resume command ran. */
export interface ResumeSessionOutcome {
  session: Session;
  resumeCommandResult?: HookCommandResult;
}

/**
 * Dependencies injected by SessionManager.
 * Uses closures to capture late-bound state so values are always current at call time.
 */
export interface SessionPauseResumeDeps {
  getSession: (id: string) => InternalSession | undefined;
  setSession: (id: string, session: InternalSession) => void;
  /** Store the conversation the worker's terminal is in, before it is stopped. Bounded; never rejects. */
  adoptCurrentConversation?: (session: InternalSession, worker: InternalAgentWorker) => Promise<void>;
  deleteSession: (id: string) => void;
  sessionRepository: SessionRepository;
  // Narrow the surface of WorkerManager to the four methods this service
  // actually uses. This makes the dependency contract structural (a partial
  // mock matches the type without `as unknown as` casts) and prevents the
  // service from quietly growing additional dependencies on WorkerManager
  // without the test fixture noticing.
  workerManager: Pick<
    WorkerManager,
    | 'killWorker'
    | 'restoreWorkersFromPersistence'
    | 'activateAgentWorkerPty'
    | 'activateTerminalWorkerPty'
  >;
  /**
   * Deactivate an embedded-agent worker's subprocess. Embedded-agent workers
   * are not PTY-backed, so `workerManager.killWorker` silently no-ops on them
   * (subprocess leak). The pause path routes them here instead.
   */
  deactivateEmbeddedAgentWorker: (sessionId: string, workerId: string) => Promise<void>;
  /**
   * Activate an embedded-agent worker (idempotent — same entry point every
   * other activation path uses). Used by the revival hook below to
   * auto-activate workers with an undelivered initial-prompt obligation.
   */
  activateEmbeddedAgentWorker: (sessionId: string, workerId: string) => Promise<void>;
  checkFolder: FolderChecker;
  getRepositoryEnvVars: (sessionId: string) => Promise<Record<string, string>>;
  getPathResolverForSession: (session: InternalSession) => SessionDataPathResolver;
  toPublicSession: (session: InternalSession) => Session;
  toPersistedSessionWithServerPid: (session: InternalSession, serverPid: number | null) => PersistedSession;
  persistedToPublicSession: (p: PersistedSession) => Session;
  getWorkerActivityState: (sessionId: string, workerId: string) => AgentActivityState | undefined;
  getSessionLifecycleCallbacks: () => SessionLifecycleCallbacks | undefined;
  getWebSocketCallbacks: () => WebSocketCallbacks | null;
  notificationManager: NotificationManager | null;
  messageService: MessageService;
  userRepository: UserRepository | null;
  resolveSpawnUsername: (createdBy: string | undefined, userRepo: UserRepository | null) => Promise<string>;
  /** Called once a paused session is running again. Must not throw. */
  onSessionResumed?: (session: InternalSession) => void;
  startBranchWatching: (sessionId: string, locationPath: string, currentBranch: string) => Promise<void>;
  stopBranchWatching: (sessionId: string) => void;
  /** Registered pause participants as [name, participant], in registration order. */
  getPauseParticipants: () => ReadonlyArray<readonly [string, PauseParticipant]>;
  /** Orders the pause's snapshot after the saves in flight and refuses later ones. */
  saveGate: Pick<SessionSaveGate, 'sealWhenIdle' | 'unseal'>;
  /** True while a pause for the session is in flight. */
  isPausing: (id: string) => boolean;
  /**
   * Deliver what was deferred while the session was paused (one digest per
   * worker). `pausedAt` is the pause time read from the row before the resume
   * clears it.
   */
  flushDeferredNotifications: (id: string, pausedAt?: string | null) => Promise<void>;
  getServerPid: () => number;
  /** Whether the session's repository has a non-blank pause or resume command configured. */
  hasSessionHookCommand: (kind: 'pause' | 'resume', session: InternalSession) => boolean;
  /**
   * Run the repository's pause or resume command for a worktree session as
   * `username`. Resolves `undefined` when there is nothing to run (no command
   * configured, unknown repository, or a non-worktree session).
   * `callerSessionId` is the MCP caller's session id (caller-command
   * provenance, logged only), when one is known.
   */
  runSessionHookCommand: (
    kind: 'pause' | 'resume',
    session: InternalSession,
    username: string,
    callerSessionId?: string,
  ) => Promise<HookCommandResult | undefined>;
  /**
   * Append the restore-boundary marker to a revived PTY worker's output
   * stream. No-op expectation for non-PTY workers --
   * only called for 'agent'/'terminal' workers below.
   */
  appendRestoreBoundaryMarker: (
    worker: InternalPtyWorker,
    sessionId: string,
    resolver: SessionDataPathResolver,
    restoredAt: Date,
    freshConversation?: boolean,
  ) => Promise<void>;
}

/**
 * The holder of a session's lifecycle lock. `'deletion'` is reference-counted:
 * concurrent deletions of one session share it and are serialized or joined by
 * the manager's own in-flight deletion map, not by this lock.
 */
type SingleHolder = 'resume' | 'conversion' | 'prepare' | 'parameters' | 'server-pause' | 'folder-repair';

type LifecycleLock =
  | { holder: SingleHolder }
  | { holder: 'deletion'; count: number };

export class SessionPauseResumeService {
  /**
   * One shared exclusion per session, across an ordinary resume, an ownership
   * conversion and a deletion: `SessionOwnershipConversionService`
   * acquires this for `'conversion'` for the whole duration of its `convert`
   * call (including its own step-6 continuation resume), so a concurrent
   * ordinary resume that is still waiting inside its resume hook -- and has
   * therefore not yet called `setSession()` -- cannot be overtaken by a
   * conversion that would otherwise commit underneath it and then mistake
   * the ordinary resume's later `setSession()` for its own successful resume.
   */
  private lifecycleLocks = new Map<string, LifecycleLock>();

  constructor(private readonly deps: SessionPauseResumeDeps) {}

  /** Acquire the shared session-lifecycle exclusion. False when another holder already has it. */
  acquireLifecycleLock(
    id: string,
    holder: SingleHolder,
  ): boolean {
    if (this.lifecycleLocks.has(id)) return false;
    this.lifecycleLocks.set(id, { holder });
    return true;
  }

  /** Release the lock a holder other than a deletion acquired. */
  releaseLifecycleLock(id: string): void {
    this.lifecycleLocks.delete(id);
  }

  /**
   * Acquire the lock for a deletion. Succeeds when the lock is free or already
   * held by a deletion; false while a resume or a conversion holds it. Each
   * successful call needs one {@link releaseDeletionLock}.
   */
  acquireDeletionLock(id: string): boolean {
    const lock = this.lifecycleLocks.get(id);
    if (!lock) {
      this.lifecycleLocks.set(id, { holder: 'deletion', count: 1 });
      return true;
    }
    if (lock.holder !== 'deletion') return false;
    lock.count += 1;
    return true;
  }

  /** Drop one deletion hold; the lock is free when the last one is dropped. */
  releaseDeletionLock(id: string): void {
    const lock = this.lifecycleLocks.get(id);
    if (lock?.holder !== 'deletion') return;
    lock.count -= 1;
    if (lock.count === 0) this.lifecycleLocks.delete(id);
  }

  /** Who currently holds the lock for a session, if anyone. */
  peekLifecycleLockHolder(id: string): LifecycleLock['holder'] | undefined {
    return this.lifecycleLocks.get(id)?.holder;
  }

  /**
   * Pause a session: kill all PTY workers, remove from memory, preserve persistence.
   * Only available for worktree sessions. Quick sessions should use deleteSession instead.
   *
   * @param id - Session ID to pause
   * @param origin - Who asked for the pause, stored with the pause time
   * @returns `paused: true` if the session was paused (with the pause command's
   *   result when one ran), `paused: false` if not found or is a quick session
   */
  async pauseSession(
    id: string,
    origin: PauseOrigin,
    callerSessionId?: string,
    options: PauseOptions = {},
  ): Promise<PauseSessionOutcome> {
    const session = this.deps.getSession(id);
    if (!session) {
      logger.warn({ sessionId: id }, 'Cannot pause session: not found in memory');
      return { paused: false };
    }

    // Quick sessions cannot be paused - they should be deleted instead
    if (session.type === 'quick') {
      logger.warn({ sessionId: id }, 'Cannot pause quick session: use delete instead');
      return { paused: false };
    }

    // Freeze timers and conditional wakeups first (synchronous): once this
    // returns no scheduled fire can be dispatched while the session goes down.
    this.runPauseParticipants(id, 'suspend');

    try {
      // Stop branch watcher before pausing
      this.deps.stopBranchWatching(id);

      // What each agent is in can only be asked while its CLI runs; asked before
      // clients are told that the session is paused.
      const adopt = (options.askCurrentConversation ?? true) ? this.deps.adoptCurrentConversation : undefined;
      const running = [...session.workers.values()].filter(
        (worker): worker is InternalAgentWorker => worker.type === 'agent' && worker.pty !== null,
      );
      if (adopt && running.length > 0) {
        await Promise.all(running.map((worker) => adopt(session, worker)));
      }

      // Notify all active Worker WebSocket connections that session is being paused
      // This must happen BEFORE killing workers so clients receive the notification
      this.deps.getWebSocketCallbacks()?.notifySessionPaused(id);

      // Kill all PTY workers (preserve output files) and clear PTY references.
      // killWorker awaits PTY exit and calls detachPty, ensuring PIDs are saved as null.
      const killPromises: Promise<void>[] = [];
      for (const worker of session.workers.values()) {
        if (worker.type === 'git-diff' || worker.type === 'file-viewer') {
          // Close the worker's watch subscriptions now (idempotent): the socket close
          // issued by notifySessionPaused reaches the connection cleanup asynchronously.
          this.deps.getWebSocketCallbacks()?.stopWorkerWatching(id, worker.id);
        } else if (worker.type === 'embedded-agent') {
          // Tear down the loop subprocess (killWorker no-ops on non-PTY workers).
          killPromises.push(this.deps.deactivateEmbeddedAgentWorker(id, worker.id));
        } else {
          // Kill PTY for agent/terminal workers (don't delete output files)
          killPromises.push(this.deps.workerManager.killWorker(worker, id));
        }
      }
      await Promise.all(killPromises);

      // Workers are down: run the repository's pause command. It never blocks the
      // pause; a failure travels back to the caller in the result.
      const pauseCommandResult = await this.runHookCommand('pause', session, callerSessionId);

      // Clean up notification state (throttle timers, debounce timers)
      this.deps.notificationManager?.cleanupSession(id);

      // Clean up inter-worker message history
      this.deps.messageService.clearSession(id);

      // Save session with serverPid = null, worker PIDs cleared, and pausedAt timestamp
      // Using save() instead of update() to persist the full session state including worker PID changes.
      // The snapshot waits for the saves in flight; later ones are refused, so
      // none can commit the live shape over this write.
      const persistedSession = await this.deps.saveGate.sealWhenIdle(session, () => {
        const snapshot = this.deps.toPersistedSessionWithServerPid(session, null);
        snapshot.pausedAt = new Date().toISOString();
        snapshot.pausedOrigin = origin;
        return snapshot;
      }, 'pause');
      try {
        await this.deps.sessionRepository.save(persistedSession);
      } catch (error) {
        // The session stays live, so its saves must work again.
        this.deps.saveGate.unseal(session);
        throw error;
      }

      // Remove from in-memory sessions Map (after successful persistence)
      this.deps.deleteSession(id);
      session.endedBy = 'pause';

      logger.info({ sessionId: id }, 'Session paused');

      // Call lifecycle callback with full public Session (includes activationState: 'hibernated')
      // persistedToPublicSession always returns hibernated state for persisted sessions
      const pausedPublicSession = this.deps.persistedToPublicSession(persistedSession) as PausedSession;
      this.deps.getSessionLifecycleCallbacks()?.onSessionPaused?.(pausedPublicSession);

      return pauseCommandResult ? { paused: true, pauseCommandResult } : { paused: true };
    } catch (error) {
      // The session stays live when the pause fails before it is removed from
      // memory: re-arm what was just suspended. If it is already gone the
      // schedules stay suspended (the session is paused).
      if (this.deps.getSession(id)) {
        this.runPauseParticipants(id, 'resume');
      }
      throw error;
    }
  }

  /**
   * Call every pause participant's suspend or resume in registration order.
   * A throwing participant is logged and does not block the others.
   */
  private runPauseParticipants(sessionId: string, operation: 'suspend' | 'resume'): void {
    for (const [name, participant] of this.deps.getPauseParticipants()) {
      try {
        participant[operation](sessionId);
      } catch (error) {
        logger.error({ err: error, participant: name, sessionId, operation }, 'Pause participant failed');
      }
    }
  }

  /**
   * Resume a paused session: load from DB, create in-memory session, restore workers.
   *
   * @param id - Session ID to resume
   * @param runResumeCommand - Whether to run the repository's resume command.
   *   True for a user-initiated resume, and for the server's resume after the
   *   lost-folder repair paused a running session; false for the other resumes
   *   the server makes by itself, where no pause command ran.
   * @returns The resumed session (with the resume command's result when one ran),
   *   or null only if it is not found in the database
   * @throws SessionFolderUnavailableError when the session's folder check is not `ok`
   * @throws SessionBusyError while another operation holds the session
   * @throws TemplateExpansionError when the agent command is refused
   * @throws ServerStoppingError when server shutdown began before a terminal was started
   * @throws SessionStartFailedError when a worker cannot start for another
   *   reason, or the resumed state cannot be saved
   */
  async resumeSession(
    id: string,
    runResumeCommand = true,
    callerSessionId?: string,
  ): Promise<ResumeSessionOutcome | null> {
    // Reject immediately, before even the in-memory check below: a
    // conversion that holds the lock may already have called pauseSession()
    // -- which awaits its DB save BEFORE removing the session from the
    // in-memory map -- so the session can still be briefly live in memory
    // while the lock is held. That in-memory hit must not be mistaken for a
    // safe, already-resumed session.
    if (this.peekLifecycleLockHolder(id) === 'conversion') {
      logger.warn({ sessionId: id }, 'Resume rejected: an ownership conversion of this session is in progress');
      throw new SessionBusyError();
    }

    // Check if session is already active in memory
    const existingSession = this.deps.getSession(id);
    if (existingSession) {
      logger.debug({ sessionId: id }, 'Session already active, returning existing');
      return { session: this.deps.toPublicSession(existingSession) };
    }

    // Prevent concurrent resume attempts for the same session, and resuming
    // one that is being deleted. 'conversion' was handled above.
    const holder = this.peekLifecycleLockHolder(id);
    if (holder) {
      logger.warn({ sessionId: id, holder }, 'Resume rejected: another operation holds the session lifecycle lock');
      throw new SessionBusyError();
    }

    // Same tick as the check above (no `await` in between), so this cannot
    // race with another acquirer between the peek and the acquire.
    this.acquireLifecycleLock(id, 'resume');

    try {
      return await this.resumeSessionInternal(id, runResumeCommand, callerSessionId);
    } finally {
      this.releaseLifecycleLock(id);
    }
  }

  /**
   * Resume a session only if its row says the server paused it, read under the
   * resume's lock. Null, and nothing done, when it is running, another operation
   * holds it, or the row says otherwise. Fails as {@link resumeSession} does.
   */
  async resumeSessionPausedByServer(id: string, runResumeCommand = false): Promise<ResumeSessionOutcome | null> {
    if (this.deps.getSession(id) || !this.acquireLifecycleLock(id, 'resume')) return null;
    try {
      // No resume command unless asked: most server pauses ran no pause command, and
      // this stands in for the auto-resume at server start, which runs none either.
      // The caller that paused a running session itself asks for it.
      return await this.resumeSessionInternal(id, runResumeCommand, undefined, 'server');
    } finally {
      this.releaseLifecycleLock(id);
    }
  }

  /**
   * Write a server pause on a row that has neither a pause time nor an owner,
   * which a start leaves behind when it refuses a resume before the session is
   * restored. The row is read under the lifecycle lock.
   *
   * @returns True when the row was written
   */
  async markPausedByServer(id: string): Promise<boolean> {
    if (this.deps.getSession(id) || !this.acquireLifecycleLock(id, 'server-pause')) return false;
    try {
      const row = await this.deps.sessionRepository.findById(id);
      if (!row || row.pausedAt || row.serverPid || row.recoveryState === 'orphaned') return false;
      return await this.deps.sessionRepository.update(id, {
        pause: { pausedAt: new Date().toISOString(), origin: 'server' },
      });
    } finally {
      this.releaseLifecycleLock(id);
    }
  }

  /**
   * Resume used only by `SessionOwnershipConversionService`'s own
   * continuation (its step 6): the conversion already holds the shared
   * lifecycle lock for this session for its entire run (see
   * `SessionOwnershipConversionService.convert`), so no concurrent resume
   * can be in flight. This intentionally bypasses the `acquireLifecycleLock`
   * guard in `resumeSession()` above, which would otherwise reject this very
   * call as "busy" on the lock the conversion itself holds.
   */
  async resumeAsLifecycleLockHolder(id: string): Promise<ResumeSessionOutcome | null> {
    const existingSession = this.deps.getSession(id);
    if (existingSession) {
      return { session: this.deps.toPublicSession(existingSession) };
    }
    try {
      return await this.resumeSessionInternal(id, true, undefined);
    } catch (error) {
      // The conversion reports every resume that did not happen in its own words.
      if (
        error instanceof SessionFolderUnavailableError ||
        error instanceof SessionStartFailedError ||
        error instanceof TemplateExpansionError
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Internal implementation of resumeSession, called after concurrency guard.
   */
  private async resumeSessionInternal(
    id: string,
    runResumeCommand: boolean,
    callerSessionId?: string,
    requiredOrigin?: PauseOrigin,
  ): Promise<ResumeSessionOutcome | null> {
    // Load from database
    const persisted = await this.deps.sessionRepository.findById(id);
    if (!persisted) {
      logger.warn({ sessionId: id }, 'Cannot resume session: not found in database');
      return null;
    }
    if (requiredOrigin && (!persisted.pausedAt || persisted.pausedOrigin !== requiredOrigin)) return null;

    // Orphaned sessions must never be resumed — they are surfaced in the UI
    // for manual deletion. See docs/design/session-data-path.md §3.
    // Throw a typed error so the route handler can return 409 with a
    // machine-readable code, distinguishing this case from "session deleted".
    if (persisted.recoveryState === 'orphaned') {
      logger.warn(
        { sessionId: id, reason: persisted.orphanedReason },
        'Cannot resume session: marked as orphaned',
      );
      throw new SessionOrphanedError(id);
    }

    // Refused before anything is written or created in memory.
    const folder = await this.deps.checkFolder(persisted.locationPath);
    if (folder.outcome !== 'ok') {
      logger.warn({ sessionId: id, outcome: folder.outcome, code: folder.code },
        'Cannot resume session: folder is not available');
      throw new SessionFolderUnavailableError(folder.outcome, folder.code);
    }

    // Create in-memory InternalSession from persisted data
    const workers = this.deps.workerManager.restoreWorkersFromPersistence(persisted.workers);
    const baseSession = {
      id: persisted.id,
      locationPath: persisted.locationPath,
      status: 'active' as const,
      createdAt: persisted.createdAt,
      workers,
      initialPrompt: persisted.initialPrompt,
      initialPromptDelivered: persisted.initialPromptDelivered,
      title: persisted.title,
      parentSessionId: persisted.parentSessionId,
      parentWorkerId: persisted.parentWorkerId,
      createdBy: persisted.createdBy,
      initiatedBy: persisted.initiatedBy,
      dataScope: persisted.dataScope,
      dataScopeSlug: persisted.dataScopeSlug,
      recoveryState: persisted.recoveryState,
      orphanedAt: persisted.orphanedAt,
      orphanedReason: persisted.orphanedReason,
    };

    const internalSession: InternalSession = persisted.type === 'worktree'
      ? {
          ...baseSession,
          type: 'worktree',
          repositoryId: persisted.repositoryId,
          worktreeId: persisted.worktreeId,
        }
      : {
          ...baseSession,
          type: 'quick',
        };

    // Run the repository's resume command before any worker comes up. It never
    // blocks the resume; a failure travels back to the caller in the result.
    if (!runResumeCommand && this.deps.hasSessionHookCommand('resume', internalSession)) {
      logger.info(
        { sessionId: id, reason: requiredOrigin === 'server' ? 'server-paused' : 'server-start' },
        'Skipping the resume command: a resume the server makes by itself brings workers back only',
      );
    }
    const resumeCommandResult = runResumeCommand
      ? await this.runHookCommand('resume', internalSession, callerSessionId)
      : undefined;

    // Add to sessions Map
    this.deps.setSession(id, internalSession);

    // Restore all PTY workers, always continuing their conversation.
    const repositoryId = internalSession.type === 'worktree' ? internalSession.repositoryId : undefined;
    const restoredAt = new Date();
    try {
      const repositoryEnvVars = await this.deps.getRepositoryEnvVars(id);
      const resolver = this.deps.getPathResolverForSession(internalSession);
      const username = await this.deps.resolveSpawnUsername(internalSession.createdBy, this.deps.userRepository);
      for (const worker of workers.values()) {
        if (worker.type === 'agent') {
          // Reviving an already-existing worker (not a fresh start): the
          // conversation always continues, same as restoreWorker.
          const startupIntent = resolveStartupIntent('continue', {
            deliverInitialPromptOnActivation: worker.deliverInitialPromptOnActivation,
            initialPrompt: internalSession.initialPrompt,
            initialPromptDelivered: internalSession.initialPromptDelivered,
          });
          const activation = await nullIfSuperseded(this.deps.workerManager.activateAgentWorkerPty(worker, {
            session: internalSession,
            sessionId: id,
            locationPath: persisted.locationPath,
            repositoryEnvVars,
            username,
            resolver,
            agentId: worker.agentId,
            startupIntent,
            repositoryId,
            context: {
              parentSessionId: internalSession.parentSessionId,
              parentWorkerId: internalSession.parentWorkerId,
            },
            revived: true,
            createdByUserId: internalSession.createdBy,
          }));
          // The worker was deleted, or a restart took it over, while this waited. A restart may still
          // be running, or may fail and leave this object without a terminal for a later attach or
          // restart. Either way the resume does not mark it.
          if (!activation) continue;
          const { spawned, startedNewConversation } = activation;
          // An attach that started the terminal first has marked it.
          if (spawned) {
            await this.deps.appendRestoreBoundaryMarker(worker, id, resolver, restoredAt, startedNewConversation);
          }
        } else if (worker.type === 'terminal') {
          const activation = await nullIfSuperseded(this.deps.workerManager.activateTerminalWorkerPty(worker, {
            session: internalSession,
            sessionId: id,
            locationPath: persisted.locationPath,
            repositoryEnvVars,
            username,
            resolver,
            revived: true,
          }));
          if (!activation) continue;
          if (activation.spawned) {
            await this.deps.appendRestoreBoundaryMarker(worker, id, resolver, restoredAt);
          }
        } else if (worker.type === 'embedded-agent') {
          if (hasUndeliveredInitialPrompt(worker, internalSession)) {
            try {
              await this.deps.activateEmbeddedAgentWorker(id, worker.id);
              logger.info(
                { sessionId: id, workerId: worker.id },
                'Auto-activated embedded-agent worker with undelivered initial-prompt obligation on revival',
              );
            } catch (err) {
              // The shutdown refuses the resume as a whole, as it does for a terminal.
              if (err instanceof ServerStoppingError) throw err;
              logger.warn(
                { sessionId: id, workerId: worker.id, err },
                'Failed to auto-activate embedded-agent worker on revival; leaving deactivated',
              );
            }
          }
        }
        // git-diff and file-viewer workers don't need PTY activation
      }
    } catch (err) {
      // PTY activation failed - clean up and throw
      if (err instanceof ServerStoppingError) {
        logger.info({ sessionId: id }, 'Session not resumed: the server is shutting down');
      } else {
        logger.error({ sessionId: id, err }, 'Failed to activate PTY workers during session resume');
      }

      await this.rollBackResume(
        internalSession,
        persisted,
        'Failed to restore paused state after resume failure',
      );

      // These two messages are safe to show; any other cause stays in the log.
      if (err instanceof TemplateExpansionError || err instanceof ServerStoppingError) throw err;
      throw new SessionStartFailedError();
    }

    // Update DB: set serverPid = process.pid and clear pausedAt (marks session as active).
    // Reuses the same save() pattern pauseSession() uses above -- a full
    // session persist (not sessionRepository.update) so every revived PTY
    // worker's newly-activated pid is written to the `workers` table too.
    try {
      const persistedSession = this.deps.toPersistedSessionWithServerPid(internalSession, this.deps.getServerPid());
      await this.deps.sessionRepository.save(persistedSession);
    } catch (err) {
      logger.error({ sessionId: id, err }, 'Failed to persist resumed state, rolling back in-memory resume');

      await this.rollBackResume(
        internalSession,
        persisted,
        'Failed to persist rollback after resume persistence failure',
      );

      throw new SessionStartFailedError();
    }

    logger.info({ sessionId: id }, 'Session resumed');
    this.deps.onSessionResumed?.(internalSession);

    // Start branch watcher for worktree sessions
    if (internalSession.type === 'worktree') {
      await this.deps.startBranchWatching(id, internalSession.locationPath, internalSession.worktreeId);
    }

    const publicSession = this.deps.toPublicSession(internalSession);

    // Collect activity states for resumed session's workers
    const activityStates: WorkerActivityInfo[] = [];
    for (const worker of publicSession.workers) {
      if (worker.type === 'agent' || worker.type === 'embedded-agent') {
        const state = this.deps.getWorkerActivityState(id, worker.id);
        if (state) {
          activityStates.push({ sessionId: id, workerId: worker.id, activityState: state });
        }
      }
    }

    // Call lifecycle callback with activity states
    // After resume, session is always in running state
    this.deps.getSessionLifecycleCallbacks()?.onSessionResumed?.(publicSession as RunningSession, activityStates);

    // Deliver what arrived while paused, THEN re-arm timers and wakeups
    // (continuing with their remaining wait), so a schedule that came due during
    // the pause fires after the digest. Reached only after activation and
    // persistence succeeded. The resume request does not wait for the flush. The
    // check and the re-arm share one synchronous tick: a pause that began during
    // the flush owns the schedules (its own resume re-arms them).
    void this.deps
      .flushDeferredNotifications(id, persisted.pausedAt)
      .catch((error: unknown) => {
        logger.error({ sessionId: id, err: error }, 'Failed to flush deferred notifications');
      })
      .finally(() => {
        if (!this.deps.isPausing(id) && this.deps.getSession(id)) {
          this.runPauseParticipants(id, 'resume');
        }
      });

    return resumeCommandResult
      ? { session: publicSession, resumeCommandResult }
      : { session: publicSession };
  }

  /**
   * Undo a resume that put the session into memory and then failed: stop
   * everything that runs for the session, whoever started it (the resume, an
   * attach, a client), take it out of memory and write the row as paused.
   */
  private async rollBackResume(
    session: InternalSession,
    found: PersistedSession,
    failureMessage: string,
  ): Promise<void> {
    // Marked as a completed pause marks it: from here the spawn guard refuses every
    // activation that has not spawned yet, as pausing, so what runs now is all there is.
    session.endedBy = 'pause';

    // Embedded agents before the session leaves memory: deactivation looks it up there.
    const embeddedAgentIds = [...session.workers.values()]
      .filter((worker) => worker.type === 'embedded-agent')
      .map((worker) => worker.id);
    await this.deactivateEmbeddedAgentWorkers(session.id, embeddedAgentIds);

    this.deps.deleteSession(session.id);
    const withTerminal = [...session.workers.values()].filter(
      (worker): worker is InternalPtyWorker =>
        (worker.type === 'agent' || worker.type === 'terminal') && worker.pty !== null,
    );
    const stops = await Promise.allSettled(
      withTerminal.map((worker) => this.deps.workerManager.killWorker(worker, session.id)),
    );
    for (const [index, stop] of stops.entries()) {
      if (stop.status === 'rejected') {
        logger.error(
          { sessionId: session.id, workerId: withTerminal[index]!.id, err: stop.reason },
          'Failed to stop a worker while rolling back a resume',
        );
      }
    }

    await this.restorePausedState(session, found, failureMessage);
  }

  /**
   * Write the row of a session whose resume is being rolled back as paused
   * again, so it can be resumed later. It keeps the pause the resume found, or
   * the one made while the resume was failing; a row that was not paused is
   * the server's pause. Never throws.
   */
  private async restorePausedState(
    session: InternalSession,
    found: PersistedSession,
    failureMessage: string,
  ): Promise<void> {
    // An agent that exited during the resume may still be saving the live shape.
    // Wait for it and refuse later saves, so none lands over the paused state.
    await this.deps.saveGate.sealWhenIdle(session, () => undefined, 'pause');
    try {
      // The repository keeps a pause other than the one found, in the same
      // write, so one a person makes at any moment is never overwritten.
      await this.deps.sessionRepository.restorePause(
        session.id,
        found.pausedAt ?? null,
        found.pausedAt
          ? { pausedAt: found.pausedAt, origin: found.pausedOrigin ?? null }
          : { pausedAt: new Date().toISOString(), origin: 'server' },
      );
    } catch (err) {
      logger.error({ sessionId: session.id, err }, failureMessage);
    }
  }

  /**
   * Run the pause / resume command as the session's spawn user. Never throws:
   * a failure (including identity resolution or the runner itself throwing)
   * becomes a failed result so the pause / resume always completes.
   */
  private async runHookCommand(
    kind: 'pause' | 'resume',
    session: InternalSession,
    callerSessionId?: string,
  ): Promise<HookCommandResult | undefined> {
    // Only worktree sessions belong to a repository, so only they have a command.
    if (session.type !== 'worktree') return undefined;
    try {
      const username = await this.deps.resolveSpawnUsername(session.createdBy, this.deps.userRepository);
      return await this.deps.runSessionHookCommand(kind, session, username, callerSessionId);
    } catch (err) {
      logger.warn({ sessionId: session.id, kind, err }, 'Session hook command could not be run');
      return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
    }
  }

  /**
   * Deactivate embedded-agent workers as part of resume rollback. Uses
   * `Promise.allSettled` (not `Promise.all`) so one worker's deactivation
   * failure never blocks the others, nor the rest of the rollback.
   */
  private async deactivateEmbeddedAgentWorkers(
    sessionId: string,
    workerIds: string[],
  ): Promise<void> {
    const results = await Promise.allSettled(
      workerIds.map((workerId) => this.deps.deactivateEmbeddedAgentWorker(sessionId, workerId)),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        logger.warn(
          { sessionId, workerId: workerIds[index], err: result.reason },
          'Failed to deactivate embedded-agent worker during resume rollback',
        );
      }
    }
  }
}
