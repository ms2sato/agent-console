import * as fsPromises from 'fs/promises';
import * as path from 'path';
import type { Kysely } from 'kysely';
import type { Database } from '../database/schema.js';
import type { PersistedSession, PersistedWorker } from '../repositories/persisted-types.js';
import type { SessionRepository } from '../repositories/index.js';
import type { WorkerOutputFileManager } from '../lib/worker-output-file.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import { InvalidSessionDataScopeError, resolveSessionScopePayload } from '../lib/session-data-path.js';
import type { JobQueue } from '../jobs/index.js';
import { JOB_TYPES } from '../jobs/index.js';
import { getConfigDir } from '../lib/config.js';
import { isProcessAlive, processKill } from '../lib/process-utils.js';
import { createLogger } from '../lib/logger.js';
import { isErrnoException } from '../lib/type-guards.js';
import { isMultiUserAuthMode, killAsUser, shouldElevateForUser } from './privilege-elevation.js';
import { sweepOrphanProcesses } from './orphan-process-sweeper.js';
import { compareRunIdentity, type RunEnvironment, type RunIdentity, type RunWorld } from '../lib/run-identity.js';

const logger = createLogger('session-initialization');

/**
 * `runAsUser` (which `killAsUser` composes) sets no timer at all when
 * `timeoutMs` is omitted -- an elevated kill whose underlying `sudo`/NSS/
 * login-shell chain hangs would otherwise block server startup
 * indefinitely. 10s is generous for a `kill -s <SIG> -- <pid>` one-shot
 * command while still bounding the worst case.
 */
const KILL_AS_USER_TIMEOUT_MS = 10_000;

/**
 * Generous bound for the SESSION_ID marker sweep script. Unlike a single
 * `kill -s <SIG> -- <pid>` command, the sweep script
 * scans every numeric `/proc` entry, waits out a grace period (default
 * 2s), then polls (up to ~1s) for the SIGKILL escalation to land -- so it
 * needs materially more headroom than `KILL_AS_USER_TIMEOUT_MS`.
 */
const SWEEP_ORPHAN_PROCESSES_TIMEOUT_MS = 20_000;

/** Callback to check if a session is already loaded in memory. */
type SessionInMemoryChecker = (id: string) => boolean;

/** Callback to check if a filesystem path exists. */
type PathExistsChecker = (path: string) => Promise<boolean>;

/** Callback to resolve a SessionDataPathResolver for a persisted session. */
type PersistedSessionPathResolverFactory = (persisted: PersistedSession) => SessionDataPathResolver;

/** Callback to compute a session's base directory; throws `InvalidSessionDataScopeError` on invalid metadata. */
type PersistedSessionBaseDirFactory = (persisted: PersistedSession) => string;

/** Made once per start and passed to every step that reads a stored pid. */
interface RunDecision {
  world: RunWorld;
  identity: RunIdentity | null;
}

/** Why a stored pid gets no signal; null when it may be signalled. */
type SignalSkipReason = 'server-process' | 'started-after-server' | 'process-gone' | 'process-unreadable';

interface SignalGuard {
  check: (pid: number) => Promise<SignalSkipReason | null>;
  /** Whether a skip is worth a log line. */
  logSkips: boolean;
}

/** True when stored pids say nothing about processes in this run. */
function storedPidsAreStale(world: RunWorld): boolean {
  return world === 'different' || world === 'no-record';
}

function withoutPid(worker: PersistedWorker): PersistedWorker {
  return worker.type === 'git-diff' || worker.type === 'file-viewer' ? worker : { ...worker, pid: null };
}

interface SessionInitializationDeps {
  sessionRepository: SessionRepository;
  pathExists: PathExistsChecker;
  isSessionInMemory: SessionInMemoryChecker;
  workerOutputFileManager: WorkerOutputFileManager;
  jobQueue: JobQueue | null;
  /**
   * Handle the orphan-session cleanup enqueue and the row delete share a
   * transaction on. Absent: the two writes run separately, as before.
   */
  db?: Kysely<Database> | null;
  getPathResolverForPersistedSession: PersistedSessionPathResolverFactory;
  /** Pure base-dir computation. Used by the orphan detector — throws on invalid metadata. */
  baseDirForPersistedSession: PersistedSessionBaseDirFactory;
  getServerPid: () => number;
  /**
   * Resolves the OS user that owns a session's worker PIDs, so
   * `killOrphanWorkers` can elevate via `killAsUser` when the workers were
   * spawned under a different OS user than the server process (multi-user
   * mode).
   */
  resolveSpawnUsername: (createdBy?: string) => Promise<string>;
  /**
   * Optional injection point for the SESSION_ID marker sweep. Defaults to
   * the real `sweepOrphanProcesses` when omitted.
   * Threaded through to `sweepSessionProcesses`'s own `sweepImpl` opt --
   * exposed at the deps level (rather than only reachable via the static
   * method's own opts) because `initializeSessions` / `cleanupOrphanProcesses`
   * call `sweepSessionProcesses` through the instance, not directly, so
   * tests exercising those instance methods need a seam here to avoid
   * spawning real elevated-shell subprocesses.
   */
  sweepOrphanProcessesImpl?: typeof sweepOrphanProcesses;
  /**
   * Run identity and process facts behind the stored-pid decisions. Absent:
   * the identity counts as unknown (the unsupported-platform behaviour) and
   * no run record is written. Production passes `createRunEnvironment()`.
   */
  runEnvironment?: RunEnvironment;
}

/**
 * Startup-only scope note: `sweepSessionProcesses` is invoked from
 * `initializeSessions` / `cleanupOrphanProcesses` ONLY --
 * i.e. only at server-startup orphan recovery, alongside the existing
 * `killOrphanWorkers` calls. It is deliberately NOT wired into
 * `deleteSession`-time cleanup or `shutdownAppContext`: both of those
 * paths already know precisely which pids/workers they are tearing down
 * (no discovery problem to solve), and running a tree-wide `/proc` scan on
 * every session delete or server shutdown would add elevated-shell latency
 * to hot paths for no corresponding benefit. The marker sweep exists to
 * catch processes that a normal (non-crash) teardown never loses track of
 * in the first place -- it is a startup recovery mechanism, not a
 * steady-state cleanup mechanism.
 */
export class SessionInitializationService {
  constructor(private readonly deps: SessionInitializationDeps) {}

  /**
   * Initialize sessions from persistence and clean up orphan processes.
   *
   * Order of operations:
   *   1. Detect sessions with invalid/missing data-path metadata and mark them
   *      as `recoveryState='orphaned'`.
   *   2. Emit a one-time fragmentation report (informational only).
   *   3. Run the existing session initialization (kill dead-server workers,
   *      remove sessions whose locationPath is gone, prepare auto-resume).
   *   4. Clean up orphan processes from other dead servers.
   *
   * Steps 3 and 4 follow one decision about whether the stored pids belong to
   * this run's world (see `run-identity.ts`); the run record is written after
   * them.
   *
   * @returns Session IDs that were previously active and should be auto-resumed.
   *          Sessions with `recoveryState='orphaned'` are excluded.
   */
  async initialize(): Promise<string[]> {
    const run = await this.decideRun();
    await this.detectOrphans();
    await this.fragmentationReport();
    const autoResumeSessionIds = await this.initializeSessions(run);
    await this.cleanupOrphanProcesses(run);
    await this.deps.runEnvironment?.writeRecord(run.identity);
    return autoResumeSessionIds;
  }

  private async decideRun(): Promise<RunDecision> {
    const environment = this.deps.runEnvironment;
    if (!environment) return { world: 'unsupported', identity: null };
    const identity = await environment.readCurrentIdentity();
    const recorded = identity ? await environment.readRecordedIdentity() : null;
    return { world: compareRunIdentity(identity, recorded), identity };
  }

  /** Guards for a signal to a stored pid. Not used when stored pids are stale: then nothing is signalled. */
  private signalGuard(run: RunDecision): SignalGuard {
    const serverPid = this.deps.getServerPid();
    const environment = this.deps.runEnvironment;
    if (run.world !== 'same' || !environment) {
      return { check: async (pid) => (pid === serverPid ? 'server-process' : null), logSkips: false };
    }
    return {
      logSkips: true,
      check: async (pid) => {
        if (pid === serverPid) return 'server-process';
        // A signal sent to a thread id reaches the whole process.
        const threadGroup = await environment.readThreadGroupId(pid);
        if (threadGroup.kind !== 'value') return `process-${threadGroup.kind}`;
        if (threadGroup.value === serverPid) return 'server-process';
        const startedAt = await environment.readStartTime(pid);
        if (startedAt.kind !== 'value') return `process-${startedAt.kind}`;
        const serverStartedAt = await environment.readStartTime(serverPid);
        if (serverStartedAt.kind !== 'value') return 'process-unreadable';
        return startedAt.value > serverStartedAt.value ? 'started-after-server' : null;
      },
    };
  }

  /** Whether `serverPid` (not this server's own pid) is another running server. */
  private async isAnotherLiveServer(run: RunDecision, serverPid: number): Promise<boolean> {
    if (!isProcessAlive(serverPid)) return false;
    if (run.world !== 'same' || !this.deps.runEnvironment) return true;
    const threadGroup = await this.deps.runEnvironment.readThreadGroupId(serverPid);
    // No /proc entry also describes a live process hidden by hidepid.
    if (threadGroup.kind === 'gone') return isProcessAlive(serverPid);
    // Unreadable: nothing is known, so the session stays with its recorded owner.
    return !(threadGroup.kind === 'value' && threadGroup.value === this.deps.getServerPid());
  }

  private logIgnoredPids(run: RunDecision, sessions: PersistedSession[]): void {
    if (!storedPidsAreStale(run.world)) return;
    let ignoredServerPids = 0;
    let ignoredWorkerPids = 0;
    for (const session of sessions) {
      if (this.deps.isSessionInMemory(session.id)) continue;
      if (session.recoveryState === 'orphaned' || session.pausedAt) continue;
      if (session.serverPid) ignoredServerPids++;
      ignoredWorkerPids += session.workers.filter(
        (worker) => worker.type !== 'git-diff' && worker.type !== 'file-viewer' && worker.pid !== null,
      ).length;
    }
    if (ignoredServerPids === 0 && ignoredWorkerPids === 0) return;
    logger.info(
      {
        ignoredServerPids,
        ignoredWorkerPids,
        reason: run.world === 'different' ? 'run-identity-changed' : 'no-run-record',
      },
      'Ignored stored process ids from another run',
    );
  }

  /**
   * Mark sessions whose persisted (scope, slug) pair cannot be resolved as
   * orphaned. Only durable metadata problems trigger marking — transient FS
   * errors do not (the helper is pure string manipulation).
   * See docs/design/session-data-path.md §8.
   */
  private async detectOrphans(): Promise<void> {
    const persistedSessions = await this.deps.sessionRepository.findAll();
    let healthy = 0;
    let orphaned = 0;
    const reasonsHistogram: Record<string, number> = {};

    for (const session of persistedSessions) {
      // Already marked orphan — count but don't re-mark.
      if (session.recoveryState === 'orphaned') {
        orphaned++;
        const reason = session.orphanedReason ?? 'unknown';
        reasonsHistogram[reason] = (reasonsHistogram[reason] ?? 0) + 1;
        continue;
      }

      try {
        this.deps.baseDirForPersistedSession(session);
        healthy++;
      } catch (err) {
        if (!(err instanceof InvalidSessionDataScopeError)) {
          // Unexpected error type — re-throw. Pure helper shouldn't raise anything else.
          throw err;
        }
        const reason = 'path_resolution_failed';
        try {
          await this.deps.sessionRepository.update(session.id, {
            recoveryState: 'orphaned',
            orphanedAt: Date.now(),
            orphanedReason: reason,
          });
        } catch (updateErr) {
          logger.error(
            { sessionId: session.id, err: updateErr },
            'Failed to mark session as orphaned'
          );
          continue;
        }
        orphaned++;
        reasonsHistogram[reason] = (reasonsHistogram[reason] ?? 0) + 1;
        logger.warn({ sessionId: session.id, reason, err: err.message }, 'Marked session orphaned');
      }
    }

    logger.info({ healthy, orphaned, reasonsHistogram }, 'Orphan detection completed');
  }

  /**
   * One-time informational scan for fragmented session-data directories.
   * Scans `<configDir>/_quick/outputs/` and `<configDir>/outputs/` (flat);
   * for each `sid` directory that corresponds to a DB session of type
   * 'worktree', logs a warn with `{ sessionId, path, size, mtime }`.
   * Never deletes or moves anything.
   * See docs/design/session-data-path.md §"One-time fragmentation report".
   */
  private async fragmentationReport(): Promise<void> {
    try {
      const configDir = getConfigDir();
      const persisted = await this.deps.sessionRepository.findAll();
      const worktreeIds = new Set(
        persisted.filter((s) => s.type === 'worktree').map((s) => s.id)
      );

      const candidates = [
        path.join(configDir, '_quick', 'outputs'),
        path.join(configDir, 'outputs'),
      ];

      for (const dir of candidates) {
        let entries: string[];
        try {
          entries = await fsPromises.readdir(dir);
        } catch (err) {
          if (isErrnoException(err) && err.code === 'ENOENT') continue;
          logger.warn({ dir, err }, 'Failed to read fragmentation-report directory');
          continue;
        }
        for (const sid of entries) {
          if (!worktreeIds.has(sid)) continue;
          const full = path.join(dir, sid);
          try {
            const stat = await fsPromises.stat(full);
            logger.warn(
              { sessionId: sid, path: full, size: stat.size, mtime: stat.mtimeMs },
              'Fragmented worktree-session data directory detected'
            );
          } catch {
            // Ignore stat failures — this is informational only.
          }
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Fragmentation report failed; continuing startup');
    }
  }

  /**
   * Process persisted sessions on startup.
   * Sessions whose serverPid is dead (or missing) are prepared for auto-resume:
   * orphan worker processes are killed, and the session is saved with serverPid=null
   * but pausedAt=null so it can be auto-resumed.
   * Sessions that were explicitly paused (pausedAt is set) remain paused.
   * Sessions owned by other live servers are left untouched.
   * When the stored pids are from another run's world, `serverPid` is ignored
   * and no worker pid is signalled.
   * Sessions whose locationPath no longer exists are removed as orphans.
   *
   * @returns Session IDs that should be auto-resumed (were active before server died).
   */
  private async initializeSessions(run: RunDecision): Promise<string[]> {
    const persistedSessions = await this.deps.sessionRepository.findAll();
    this.logIgnoredPids(run, persistedSessions);
    const stalePids = storedPidsAreStale(run.world);
    const currentServerPid = this.deps.getServerPid();
    const sessionsToSave: PersistedSession[] = [];
    const orphanSessions: PersistedSession[] = [];
    const autoResumeSessionIds: string[] = [];
    let killedWorkerCount = 0;
    let sweptProcessCount = 0;
    let pathNotFoundCount = 0;

    for (const session of persistedSessions) {
      // Skip if already in memory (shouldn't happen, but safety check)
      if (this.deps.isSessionInMemory(session.id)) continue;

      // Orphaned sessions: preserve in DB but never auto-resume.
      // They remain visible in the UI for manual deletion.
      if (session.recoveryState === 'orphaned') {
        sessionsToSave.push(session);
        continue;
      }

      // Paused sessions should remain paused until explicitly resumed.
      // Check pausedAt (definitive pause indicator) rather than serverPid === null,
      // because the DB mapper may convert null to undefined (#615).
      if (session.pausedAt) {
        sessionsToSave.push(session);
        continue;
      }

      // If serverPid is alive AND belongs to a different server, this session belongs to another active server
      // Keep it in persistence unchanged
      // Note: We must check serverPid !== currentServerPid to handle PID reuse by the OS.
      // If a previous server died and the OS reused its PID for this server, we should inherit the sessions.
      if (
        !stalePids &&
        session.serverPid &&
        session.serverPid !== currentServerPid &&
        (await this.isAnotherLiveServer(run, session.serverPid))
      ) {
        logger.info(
          { sessionId: session.id, serverPid: session.serverPid },
          'Session belongs to another running server; leaving it untouched',
        );
        sessionsToSave.push(session);
        continue;
      }

      // serverPid is dead or missing - validate path before inheriting
      // Validate that locationPath still exists before inheriting session
      const pathExistsResult = await this.deps.pathExists(session.locationPath);
      if (!pathExistsResult) {
        logger.warn({ sessionId: session.id, locationPath: session.locationPath },
          'Session path no longer exists, marking as orphan');
        orphanSessions.push(session);
        pathNotFoundCount++;
        continue;
      }

      // Kill any orphan worker processes first
      if (!stalePids) {
        killedWorkerCount += await SessionInitializationService.killOrphanWorkers(
          session,
          this.deps.resolveSpawnUsername,
          { signalGuard: this.signalGuard(run) },
        );
      }

      // Broader net: sweep any SESSION_ID-marked descendant processes that
      // were never tracked as a `worker.pid`. Runs unconditionally for
      // every session reaching this point, regardless of whether
      // killOrphanWorkers found anything -- that is the whole point of the
      // sweep.
      sweptProcessCount += await SessionInitializationService.sweepSessionProcesses(
        session,
        this.deps.resolveSpawnUsername,
        { sweepImpl: this.deps.sweepOrphanProcessesImpl },
      );

      // Save with serverPid=null but pausedAt=undefined to indicate auto-resume target
      const { pausedAt: _removed, ...sessionWithoutPausedAt } = session;
      sessionsToSave.push({
        ...sessionWithoutPausedAt,
        serverPid: null,
        // Stale pids must not outlive this run's record: if the server stops
        // before the resume stores new ones, the next start would read them as
        // this world's. In the same world they stay, for a later signal.
        ...(stalePids && { workers: session.workers.map(withoutPid) }),
      });
      autoResumeSessionIds.push(session.id);
    }

    // Delete orphan sessions (path no longer exists).
    // Note: the "orphan" term here refers to sessions whose locationPath is
    // gone — NOT the `recoveryState='orphaned'` lifecycle state (which is
    // preserved above, not deleted).
    for (const orphan of orphanSessions) {
      // Output-file cleanup requires a valid scope. Skip silently when missing.
      let resolver: SessionDataPathResolver | null = null;
      try {
        resolver = this.deps.getPathResolverForPersistedSession(orphan);
      } catch {
        resolver = null;
      }
      if (resolver) {
        try {
          await this.deps.workerOutputFileManager.deleteSessionOutputs(orphan.id, resolver);
        } catch (error) {
          logger.error({ sessionId: orphan.id, err: error }, 'Failed to delete worker output files for orphan session');
        }
      } else {
        logger.warn({ sessionId: orphan.id }, 'No resolver for orphan session; skipping output-file cleanup');
      }
      // Delete from database
      try {
        await this.deps.sessionRepository.delete(orphan.id);
        logger.info({ sessionId: orphan.id }, 'Removed orphan session with non-existent path');
      } catch (error) {
        logger.error({ sessionId: orphan.id, err: error }, 'Failed to delete orphan session from database');
      }
    }

    // Save sessions individually (dead-server sessions prepared for auto-resume,
    // others unchanged) -- never saveAll(), whose contract deletes every session
    // NOT in the passed set. A session findAll() silently skips as unreadable
    // (DataIntegrityError during hydrate) can never be in sessionsToSave, so
    // saveAll(sessionsToSave) would delete it -- and its worker rows -- on
    // essentially every restart.
    await this.persistSessionsToSave(sessionsToSave);

    logger.info({
      autoResumeSessions: autoResumeSessionIds.length,
      killedWorkerProcesses: killedWorkerCount,
      sweptOrphanProcesses: sweptProcessCount,
      removedOrphanSessions: pathNotFoundCount,
      serverPid: currentServerPid,
    }, 'Initialized sessions from persistence');

    return autoResumeSessionIds;
  }

  /**
   * Persist each of `sessions` via `save()` (upsert; no delete side effect),
   * never via `saveAll()` -- see the call site's comment for why. Mirrors
   * `deleteOrphanRow`'s db-presence branching: with an injected `db`, every
   * save runs inside ONE transaction; without it, each session is saved
   * separately (no shared executor).
   */
  private async persistSessionsToSave(sessions: PersistedSession[]): Promise<void> {
    if (sessions.length === 0) return;
    const { db, sessionRepository } = this.deps;
    if (db) {
      await db.transaction().execute(async (trx) => {
        for (const session of sessions) {
          await sessionRepository.save(session, trx);
        }
      });
      return;
    }
    for (const session of sessions) {
      await sessionRepository.save(session);
    }
  }

  /**
   * Delete an orphan session's row and schedule its output cleanup in ONE
   * transaction (the same order everywhere a row delete and a cleanup enqueue
   * are paired: a failed delete cannot leave a live row whose files are already
   * scheduled for deletion). The transaction body is exactly the two statements;
   * the queue is woken after commit because an enqueue on a transaction does not
   * emit by itself. Without an injected `db` the two writes run separately
   * (enqueue first) and a warning says so.
   */
  private async deleteOrphanRow(
    jobQueue: JobQueue,
    sessionId: string,
    scope: { scope: 'quick' | 'repository'; slug: string | null } | null,
  ): Promise<void> {
    const { db, sessionRepository } = this.deps;
    if (!scope) {
      await sessionRepository.delete(sessionId);
      return;
    }
    const payload = { sessionId, scope: scope.scope, slug: scope.slug };
    if (!db) {
      logger.warn(
        { sessionId },
        'No database handle injected; orphan session cleanup enqueue and row delete are not atomic',
      );
      await jobQueue.enqueue(JOB_TYPES.CLEANUP_SESSION_OUTPUTS, payload);
      await sessionRepository.delete(sessionId);
      return;
    }
    await db.transaction().execute(async (trx) => {
      await jobQueue.enqueue(JOB_TYPES.CLEANUP_SESSION_OUTPUTS, payload, { executor: trx });
      await sessionRepository.delete(sessionId, trx);
    });
    jobQueue.wake();
  }

  /**
   * Kill orphan processes from previous server run and remove orphan sessions.
   * Sessions that have been loaded into memory are preserved.
   * Only sessions from OTHER dead servers are considered orphans.
   * Orphaned and paused sessions are never deleted and their worker pids are
   * never signalled; the same holds for every session when the stored pids are
   * from another run's world. The marker sweep still runs for them.
   */
  private async cleanupOrphanProcesses(run: RunDecision): Promise<void> {
    const persistedSessions = await this.deps.sessionRepository.findAll();
    const currentServerPid = this.deps.getServerPid();
    let killedCount = 0;
    let sweptProcessCount = 0;
    let preservedCount = 0;
    const orphanSessions: PersistedSession[] = [];

    for (const session of persistedSessions) {
      // Skip sessions that this server has inherited (already in memory)
      if (this.deps.isSessionInMemory(session.id)) {
        preservedCount++;
        continue;
      }

      if (!session.serverPid) {
        logger.warn({ sessionId: session.id }, 'Session has no serverPid (legacy session), skipping cleanup');
        preservedCount++;
        continue;
      }

      if (isProcessAlive(session.serverPid)) {
        preservedCount++;
        continue;
      }

      // Kept for manual deletion or resume, or (stale pids) a dead-looking serverPid proves nothing.
      const keep = session.recoveryState === 'orphaned' || !!session.pausedAt || storedPidsAreStale(run.world);

      if (keep) {
        preservedCount++;
      } else {
        // This session's server is dead AND not inherited by this server - mark for removal
        orphanSessions.push(session);

        // Kill all workers in this session (only PTY workers have pid)
        killedCount += await SessionInitializationService.killOrphanWorkers(
          session,
          this.deps.resolveSpawnUsername,
          { signalGuard: this.signalGuard(run) },
        );
      }

      // Broader net: sweep any SESSION_ID-marked descendant processes that
      // were never tracked as a `worker.pid`. Runs unconditionally for
      // every session with a dead serverPid, kept or not.
      sweptProcessCount += await SessionInitializationService.sweepSessionProcesses(
        session,
        this.deps.resolveSpawnUsername,
        { sweepImpl: this.deps.sweepOrphanProcessesImpl },
      );
    }

    // Remove orphan sessions from persistence and delete output files
    if (orphanSessions.length > 0) {
      // Verify jobQueue is available for cleanup operations
      if (!this.deps.jobQueue) {
        throw new Error('JobQueue not available for orphan session cleanup. Ensure jobQueue is passed to SessionManager.create().');
      }
      for (const orphan of orphanSessions) {
        // Delete the row and schedule output cleanup in one transaction; skip
        // the job if scope is missing.
        const scope = resolveSessionScopePayload(orphan);
        if (!scope) {
          logger.warn({ sessionId: orphan.id }, 'No valid scope for orphan session; skipping output cleanup');
        }
        await this.deleteOrphanRow(this.deps.jobQueue, orphan.id, scope);
        logger.info({ sessionId: orphan.id }, 'Removed orphan session from persistence');
      }
    }

    logger.info({
      killedProcesses: killedCount,
      sweptOrphanProcesses: sweptProcessCount,
      removedSessions: orphanSessions.length,
      preservedSessions: preservedCount,
      serverPid: currentServerPid,
    }, 'Orphan cleanup completed');
  }

  /**
   * Kill orphan worker processes for a session.
   *
   * Resolves the session's spawn username ONCE (all workers in a session
   * share the same spawn user) and elevates via `killAsUser` when that
   * resolves to a different OS user than the server process (multi-user
   * mode) -- otherwise `process.kill` cannot signal the worker (`EPERM`) and
   * the orphan is silently left running. Non-elevated sessions keep the
   * original `processKill` path verbatim.
   *
   * Returns the number of workers successfully killed.
   */
  static async killOrphanWorkers(
    session: PersistedSession,
    resolveSpawnUsername: (createdBy?: string) => Promise<string>,
    opts: { killAsUserImpl?: typeof killAsUser; signalGuard?: SignalGuard } = {},
  ): Promise<number> {
    const killAsUserFn = opts.killAsUserImpl ?? killAsUser;
    let killedCount = 0;

    const username = await resolveSpawnUsername(session.createdBy);
    const elevated = shouldElevateForUser(username);

    // createdBy was set but resolution fell back to the server process user
    // (legacy/unresolvable createdBy) -- only worth a warn in multi-user
    // mode, where a non-elevated kill on a cross-user PID would fail.
    if (session.createdBy !== undefined && !elevated && isMultiUserAuthMode()) {
      logger.warn(
        { sessionId: session.id, createdBy: session.createdBy },
        'killOrphanWorkers: session.createdBy did not resolve to an elevated user; killing worker processes as the server process user',
      );
    }

    for (const worker of session.workers) {
      // Skip git-diff and file-viewer workers (no process) and workers with no pid (not yet activated)
      if (worker.type === 'git-diff' || worker.type === 'file-viewer' || worker.pid === null) continue;
      const pid = worker.pid;

      if (!isProcessAlive(pid)) continue;

      const skipReason = (await opts.signalGuard?.check(pid)) ?? null;
      if (skipReason) {
        if (opts.signalGuard?.logSkips) {
          logger.info(
            { sessionId: session.id, workerId: worker.id, pid, reason: skipReason },
            'Skipped signal to a stored pid',
          );
        }
        continue;
      }

      try {
        if (elevated) {
          const result = await killAsUserFn(pid, 'SIGTERM', username, { timeoutMs: KILL_AS_USER_TIMEOUT_MS });
          if (result.timedOut) {
            throw new Error(`killAsUser SIGTERM timed out after ${KILL_AS_USER_TIMEOUT_MS}ms`);
          }
          if (result.exitCode !== 0) {
            throw new Error(`killAsUser SIGTERM failed (exitCode=${result.exitCode}): ${result.stderr}`);
          }
        } else {
          processKill(pid, 'SIGTERM');
        }
        logger.info({ pid, workerId: worker.id, sessionId: session.id }, 'Killed orphan worker process');
        killedCount++;
      } catch (error) {
        logger.error({ pid, workerId: worker.id, sessionId: session.id, err: error }, 'Failed to kill orphan worker with SIGTERM');
        // Try SIGKILL as fallback for stubborn processes
        try {
          if (elevated) {
            const result = await killAsUserFn(pid, 'SIGKILL', username, { timeoutMs: KILL_AS_USER_TIMEOUT_MS });
            if (result.timedOut) {
              throw new Error(`killAsUser SIGKILL timed out after ${KILL_AS_USER_TIMEOUT_MS}ms`);
            }
            if (result.exitCode !== 0) {
              throw new Error(`killAsUser SIGKILL failed (exitCode=${result.exitCode}): ${result.stderr}`);
            }
          } else {
            processKill(pid, 'SIGKILL');
          }
          logger.info({ pid, workerId: worker.id, sessionId: session.id }, 'Killed orphan worker with SIGKILL');
          killedCount++;
        } catch {
          // Process may have exited between checks, log but continue
          logger.warn({ pid, workerId: worker.id, sessionId: session.id }, 'Failed to kill orphan worker (process may have already exited)');
        }
      }
    }
    return killedCount;
  }

  /**
   * Sweep any SESSION_ID-marked processes for a session, tree-wide -- not
   * limited to the pids tracked as `worker.pid` (that narrower path is
   * `killOrphanWorkers`, called immediately before this at both call
   * sites). See `orphan-process-sweeper.ts`'s module docs for the full
   * rationale and the scope-boundary note at the top of this file for why
   * this is startup-only.
   *
   * Resolves the session's spawn username the same way `killOrphanWorkers`
   * does (all workers in a session share the same spawn user) and always
   * calls `sweepImpl` with that resolved username -- `sweepOrphanProcesses`
   * / `runAsUser` handle the non-elevated bypass themselves when the
   * resolved username equals the server-process user.
   *
   * Best-effort: never throws. A non-success result (non-zero exit code or
   * a timeout) or a thrown error from `sweepImpl` is logged as a warn and
   * treated as "swept 0" -- this sweep is a broader net layered on top of
   * the already-tested `killOrphanWorkers` path, not the primary cleanup
   * mechanism, so a failure here must not abort session initialization.
   *
   * @returns The number of processes actually swept (0 on any failure).
   */
  static async sweepSessionProcesses(
    session: Pick<PersistedSession, 'id' | 'createdBy'>,
    resolveSpawnUsername: (createdBy?: string) => Promise<string>,
    opts: { sweepImpl?: typeof sweepOrphanProcesses } = {},
  ): Promise<number> {
    const sweep = opts.sweepImpl ?? sweepOrphanProcesses;
    const username = await resolveSpawnUsername(session.createdBy);

    try {
      const result = await sweep(session.id, username, { timeoutMs: SWEEP_ORPHAN_PROCESSES_TIMEOUT_MS });
      if (result.raw.timedOut || result.raw.exitCode !== 0) {
        logger.warn(
          {
            sessionId: session.id,
            exitCode: result.raw.exitCode,
            timedOut: result.raw.timedOut,
            stderr: result.raw.stderr,
          },
          'sweepSessionProcesses: sweep script reported a non-success result (best-effort, continuing)',
        );
        return 0;
      }
      if (result.killedCount > 0) {
        logger.info(
          { sessionId: session.id, killedCount: result.killedCount },
          'sweepSessionProcesses: swept marker-tagged orphan processes not tracked by killOrphanWorkers',
        );
      }
      return result.killedCount;
    } catch (error) {
      logger.warn(
        { sessionId: session.id, err: error },
        'sweepSessionProcesses: sweep threw (best-effort, continuing)',
      );
      return 0;
    }
  }
}
