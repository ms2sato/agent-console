import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import * as fsPromises from 'fs/promises';
import * as os from 'node:os';
import type { Kysely } from 'kysely';
import type { PersistedSession } from '../../repositories/persisted-types.js';
import type { SessionRepository, SessionUpdateFields } from '../../repositories/index.js';
import type { FolderCheck, FolderChecker } from '../../lib/folder-check.js';
import type { JobQueue } from '../../jobs/index.js';
import { JobQueue as RealJobQueue, JOB_TYPES } from '../../jobs/index.js';
import { rootLogger } from '../../lib/logger.js';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { InvalidSessionDataScopeError } from '../../lib/session-data-path.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { SessionInitializationService } from '../session-initialization-service.js';
import { isMultiUserAuthMode, type killAsUser, type RunAsUserResult } from '../privilege-elevation.js';
import type { sweepOrphanProcesses } from '../orphan-process-sweeper.js';
import {
  buildPersistedQuickSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildPersistedGitDiffWorker,
  buildPersistedFileViewerWorker,
} from '../../__tests__/utils/build-test-data.js';

// Guaranteed to differ from the test runner's own OS username, so
// `shouldElevateForUser` resolves to true whenever AUTH_MODE=multi-user is
// forced on in the elevated-path describe blocks below.
const ELEVATED_TEST_USERNAME = `not-${os.userInfo().username}`;

function okResult(overrides: Partial<RunAsUserResult> = {}): RunAsUserResult {
  return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false, ...overrides };
}

// The real `sweepOrphanProcesses` spawns a real elevated-shell subprocess
// that scans /proc. Tests exercising `initialize()` / `initializeSessions()`
// / `cleanupOrphanProcesses()` do not want that side effect by default (it
// would slow down and pollute otherwise-fast, isolated unit tests) --
// `createService()` and the integration-describe factories below default to
// this no-op fake unless a test explicitly overrides `sweepOrphanProcessesImpl`
// to assert on the wiring itself.
const noopSweepOrphanProcessesImpl: typeof sweepOrphanProcesses = async () => ({
  killedCount: 0,
  raw: okResult(),
});

const TEST_SERVER_PID = 99999;

/**
 * Raw-insert a session whose single worker fails `hydrate()` with
 * `DataIntegrityError` (an agent worker missing `agent_id`) -- `findAll()`
 * silently skips it ("unreadable"), while a raw `db.selectFrom('sessions')`
 * query still sees it directly. Same shapes as
 * `sqlite-session-repository.test.ts`'s "data integrity handling" describe
 * block. Used by the Issue #2306 tests below.
 */
async function seedUnreadableSession(db: Kysely<Database>, sessionId: string): Promise<void> {
  await db
    .insertInto('sessions')
    .values({
      id: sessionId,
      type: 'quick',
      location_path: '/unreadable/path',
      server_pid: null,
      created_at: new Date().toISOString(),
      initial_prompt: null,
      title: null,
      repository_id: null,
      worktree_id: null,
    })
    .execute();
  await db
    .insertInto('workers')
    .values({
      id: `${sessionId}-worker`,
      session_id: sessionId,
      type: 'agent',
      name: 'Agent',
      created_at: new Date().toISOString(),
      pid: null,
      agent_id: null, // Missing required field for agent -- hydrate() throws DataIntegrityError.
      base_commit: null,
    })
    .execute();
}

/**
 * `ownerPid` is alive until the start-up pass saves the session it left
 * untouched, so it is dead by the time the orphan cleanup checks it.
 */
function killOwnerAfterFirstCheck(repository: SessionRepository, ownerPid: number): void {
  mockProcess.markAlive(ownerPid);
  const realSave = repository.save.bind(repository);
  spyOn(repository, 'save').mockImplementation(async (session, executor) => {
    mockProcess.markDead(ownerPid);
    await realSave(session, executor);
  });
}

function createMockSessionRepository(sessions: PersistedSession[]): SessionRepository {
  let storedSessions = [...sessions];
  return {
    findAll: async () => [...storedSessions],
    findById: async (id: string) => storedSessions.find(s => s.id === id) ?? null,
    findByServerPid: async (pid: number) => storedSessions.filter(s => s.serverPid === pid),
    save: async (session: PersistedSession) => {
      storedSessions = storedSessions.filter(s => s.id !== session.id);
      storedSessions.push(session);
    },
    saveAll: async (newSessions: PersistedSession[]) => {
      storedSessions = [...newSessions];
    },
    update: async (id: string, updates: SessionUpdateFields) => {
      const idx = storedSessions.findIndex(s => s.id === id);
      if (idx === -1) return false;
      const current = storedSessions[idx];
      // Apply only provided (non-undefined) fields. Null is a meaningful value.
      const patch: Partial<PersistedSession> = {};
      for (const key of Object.keys(updates) as Array<keyof SessionUpdateFields>) {
        const value = updates[key];
        if (value !== undefined) {
          (patch as Record<string, unknown>)[key] = value;
        }
      }
      storedSessions[idx] = { ...current, ...patch } as PersistedSession;
      return true;
    },
    delete: async (id: string) => {
      storedSessions = storedSessions.filter(s => s.id !== id);
    },
    findPaused: async () => storedSessions.filter(s => s.serverPid === null),
  } as SessionRepository;
}

// JobQueue is a concrete class with private
// fields, so a plain object implementing only the methods a test actually
// exercises cannot satisfy the class type structurally. Each helper types
// its parameter as `Partial<X>`, so every provided method name/signature is
// checked against the real class, and performs exactly one assertion inside
// the helper body to bridge the private-member gap.
function asJobQueue(stub: Partial<JobQueue>): JobQueue {
  return stub as JobQueue;
}

function createMockJobQueue(): JobQueue {
  return asJobQueue({
    enqueue: mock(async () => 'job-id'),
  });
}

describe('SessionInitializationService', () => {
  beforeEach(() => {
    resetProcessMock();
  });

  afterEach(() => {
    resetProcessMock();
  });

  // Default same-user resolver: `AUTH_MODE` is never set to 'multi-user' in
  // this describe block's ambient environment, so `shouldElevateForUser`
  // resolves to false regardless of the resolved username — these existing
  // tests exercise the non-elevated `processKill` path via `mockProcess`,
  // unchanged from before the elevation wiring.
  const defaultResolveSpawnUsername = async (createdBy?: string): Promise<string> =>
    createdBy ?? 'test-server-user';

  function createService(options: {
    sessions: PersistedSession[];
    checkFolder?: FolderChecker;
    inMemorySessionIds?: Set<string>;
    jobQueue?: JobQueue | null;
    resolveSpawnUsername?: (createdBy?: string) => Promise<string>;
    sweepOrphanProcessesImpl?: typeof sweepOrphanProcesses;
  }) {
    const sessionRepository = createMockSessionRepository(options.sessions);
    const jobQueue = options.jobQueue === undefined ? createMockJobQueue() : options.jobQueue;
    const inMemoryIds = options.inMemorySessionIds ?? new Set<string>();

    const service = new SessionInitializationService({
      sessionRepository,
      checkFolder: options.checkFolder ?? (async () => ({ outcome: 'ok' })),
      isSessionInMemory: (id) => inMemoryIds.has(id),
      jobQueue,
      baseDirForPersistedSession: () => '/test/config/_quick',
      getServerPid: () => TEST_SERVER_PID,
      resolveSpawnUsername: options.resolveSpawnUsername ?? defaultResolveSpawnUsername,
      sweepOrphanProcessesImpl: options.sweepOrphanProcessesImpl ?? noopSweepOrphanProcessesImpl,
    });

    return { service, sessionRepository, jobQueue };
  }

  describe('initializeSessions (via initialize)', () => {
    it('should return sessions with dead serverPid as auto-resume targets', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: 12345,
      });
      // serverPid 12345 is dead (not marked alive)

      const { service, sessionRepository } = createService({ sessions: [session] });
      const autoResumeIds = await service.initialize();

      // Session should be returned as auto-resume target
      expect(autoResumeIds).toContain('session-1');

      // Session should have serverPid=null and pausedAt=undefined (ready for auto-resume)
      const saved = await sessionRepository.findAll();
      const updated = saved.find(s => s.id === 'session-1');
      expect(updated).toBeDefined();
      expect(updated!.serverPid).toBeNull();
      expect(updated!.pausedAt).toBeUndefined();
    });

    it('should preserve sessions owned by live servers and not return them as auto-resume targets', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: 12345,
      });
      mockProcess.markAlive(12345);

      const { service, sessionRepository } = createService({ sessions: [session] });
      const autoResumeIds = await service.initialize();

      expect(autoResumeIds).not.toContain('session-1');

      const saved = await sessionRepository.findAll();
      const preserved = saved.find(s => s.id === 'session-1');
      expect(preserved).toBeDefined();
      expect(preserved!.serverPid).toBe(12345);
    });

    it('should keep paused sessions (serverPid === null) unchanged and not return them as auto-resume targets', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: null,
        pausedAt: '2024-01-01T01:00:00.000Z',
      });

      const { service, sessionRepository } = createService({ sessions: [session] });
      const autoResumeIds = await service.initialize();

      expect(autoResumeIds).not.toContain('session-1');

      const saved = await sessionRepository.findAll();
      const preserved = saved.find(s => s.id === 'session-1');
      expect(preserved).toBeDefined();
      expect(preserved!.serverPid).toBeNull();
      expect(preserved!.pausedAt).toBe('2024-01-01T01:00:00.000Z');
    });

    it('should keep paused sessions with serverPid=undefined (from DB mapper) unchanged and not auto-resume them', async () => {
      // DB mapper converts server_pid=null to serverPid=undefined
      // Paused sessions must be detected by pausedAt, not just serverPid === null
      const session = buildPersistedQuickSession({
        id: 'session-paused',
        locationPath: '/some/path',
        serverPid: undefined,
        pausedAt: '2024-01-01T01:00:00.000Z',
      });

      const { service, sessionRepository } = createService({ sessions: [session] });
      const autoResumeIds = await service.initialize();

      expect(autoResumeIds).not.toContain('session-paused');

      const saved = await sessionRepository.findAll();
      const preserved = saved.find(s => s.id === 'session-paused');
      expect(preserved).toBeDefined();
      expect(preserved!.pausedAt).toBe('2024-01-01T01:00:00.000Z');
    });

    it('keeps a session whose folder is missing and saves it as paused', async () => {
      const session = buildPersistedQuickSession({
        id: 'no-folder-session',
        locationPath: '/nonexistent/path',
        serverPid: 12345,
      });
      // serverPid 12345 is dead (not marked alive)

      const { service, sessionRepository } = createService({
        sessions: [session],
        checkFolder: async () => ({ outcome: 'missing' }),
      });
      const autoResume = await service.initialize();

      const saved = await sessionRepository.findById('no-folder-session');
      expect(saved?.serverPid).toBeNull();
      expect(saved?.pausedAt).toBeDefined();
      expect(autoResume).toEqual([]);
    });

    describe('folder check that is not ok', () => {
      let warnSpy: ReturnType<typeof spyOn<typeof rootLogger, 'warn'>>;

      beforeEach(() => {
        warnSpy = spyOn(rootLogger, 'warn');
        warnSpy.mockClear();
      });

      afterEach(() => {
        warnSpy.mockRestore();
      });

      const pausedWarnings = (): unknown[] =>
        warnSpy.mock.calls
          .map((call) => call[0] as unknown)
          .filter((fields) => (fields as { event?: string }).event === 'session_paused_at_start');

      function deadSession(id: string, locationPath = `/folders/${id}`): PersistedSession {
        return buildPersistedQuickSession({
          id,
          locationPath,
          serverPid: 12345,
          workers: [
            buildPersistedAgentWorker({ id: `${id}-agent`, pid: 1111 }),
            buildPersistedTerminalWorker({ id: `${id}-terminal`, pid: 2222 }),
            buildPersistedGitDiffWorker({ id: `${id}-diff` }),
          ],
        });
      }

      async function run(sessions: PersistedSession[], folders: Record<string, FolderCheck>) {
        const swept: string[] = [];
        const context = createService({
          sessions,
          checkFolder: async (folderPath) => folders[folderPath] ?? { outcome: 'ok' },
          sweepOrphanProcessesImpl: async (sessionId) => {
            swept.push(sessionId);
            return { killedCount: 0, raw: okResult() };
          },
        });
        const deleteSpy = spyOn(context.sessionRepository, 'delete');
        const autoResume = await context.service.initialize();
        return { ...context, swept, deleteSpy, autoResume };
      }

      const pids = (session: PersistedSession | null): unknown[] =>
        (session?.workers ?? []).flatMap((w) => (w.type === 'agent' || w.type === 'terminal' ? [w.pid] : []));

      for (const [label, folder] of [
        ['missing', { outcome: 'missing', code: 'ENOENT' }],
        ['unreadable (EACCES)', { outcome: 'unknown', code: 'EACCES' }],
        ['unreadable (EIO)', { outcome: 'unknown', code: 'EIO' }],
      ] as const) {
        it(`saves a session with a ${label} folder as paused and deletes nothing`, async () => {
          const result = await run([deadSession('s1')], { '/folders/s1': folder });

          const saved = await result.sessionRepository.findById('s1');
          expect(saved?.serverPid).toBeNull();
          expect(new Date(saved!.pausedAt!).toISOString()).toBe(saved!.pausedAt!);
          expect(pids(saved)).toEqual([null, null]);
          expect(saved?.workers).toHaveLength(3);
          expect(result.autoResume).toEqual([]);
          expect(result.swept).toEqual(['s1']);
          expect(result.deleteSpy).not.toHaveBeenCalled();
          expect(result.jobQueue!.enqueue).not.toHaveBeenCalled();
          expect(pausedWarnings()).toEqual([
            { event: 'session_paused_at_start', sessionId: 's1', outcome: folder.outcome, code: folder.code },
          ]);
        });
      }

      it('keeps every row when the parent of all folders is missing', async () => {
        const sessions = ['s1', 's2', 's3'].map((id) => deadSession(id));
        const result = await run(
          sessions,
          Object.fromEntries(sessions.map((s) => [s.locationPath, { outcome: 'missing' as const }])),
        );

        const saved = await result.sessionRepository.findAll();
        expect(saved.map((s) => s.id).sort()).toEqual(['s1', 's2', 's3']);
        expect(saved.every((s) => !!s.pausedAt)).toBe(true);
        expect(result.autoResume).toEqual([]);
        expect(result.deleteSpy).not.toHaveBeenCalled();
        expect(result.jobQueue!.enqueue).not.toHaveBeenCalled();
      });

      it('boundary: no sessions', async () => {
        const result = await run([], {});

        expect(await result.sessionRepository.findAll()).toEqual([]);
        expect(result.autoResume).toEqual([]);
        expect(pausedWarnings()).toEqual([]);
      });

      it('boundary: a session with no workers', async () => {
        const result = await run(
          [buildPersistedQuickSession({ id: 's1', locationPath: '/folders/s1', serverPid: 12345, workers: [] })],
          { '/folders/s1': { outcome: 'missing' } },
        );

        expect((await result.sessionRepository.findById('s1'))?.pausedAt).toBeDefined();
        expect(result.deleteSpy).not.toHaveBeenCalled();
      });

      it('handles ok, missing, already paused and orphaned rows together', async () => {
        const pausedAt = '2024-01-01T01:00:00.000Z';
        const paused = { ...deadSession('paused'), serverPid: null, pausedAt };
        const orphaned: PersistedSession = { ...deadSession('orphaned'), recoveryState: 'orphaned' };
        const missing = { outcome: 'missing' as const };
        const result = await run(
          [deadSession('ok'), deadSession('gone'), paused, orphaned],
          { '/folders/gone': missing, '/folders/paused': missing, '/folders/orphaned': missing },
        );

        expect(result.autoResume).toEqual(['ok']);
        expect((await result.sessionRepository.findById('ok'))?.pausedAt).toBeUndefined();
        expect((await result.sessionRepository.findById('gone'))?.pausedAt).toBeDefined();
        expect((await result.sessionRepository.findById('paused'))?.pausedAt).toBe(pausedAt);
        expect((await result.sessionRepository.findById('orphaned'))?.pausedAt).toBeUndefined();
        expect(result.deleteSpy).not.toHaveBeenCalled();
        expect(pausedWarnings()).toHaveLength(1);
      });
    });

    it('should kill orphan worker processes before marking session as paused', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1',
            name: 'Claude',
            agentId: 'claude-code',
            pid: 11111,
          }),
        ],
        serverPid: 12345,
      });
      mockProcess.markAlive(11111);
      // serverPid 12345 is dead

      const { service } = createService({ sessions: [session] });
      await service.initialize();

      expect(mockProcess.wasKilled(11111)).toBe(true);
    });

    it('should skip sessions already in memory', async () => {
      const session = buildPersistedQuickSession({
        id: 'in-memory-session',
        locationPath: '/some/path',
        workers: [
          buildPersistedAgentWorker({
            id: 'worker-1',
            name: 'Claude',
            agentId: 'claude-code',
            pid: 11111,
          }),
        ],
        serverPid: 12345,
      });
      mockProcess.markAlive(11111);

      const { service } = createService({
        sessions: [session],
        inMemorySessionIds: new Set(['in-memory-session']),
      });
      await service.initialize();

      // Workers should not be killed since session is in memory
      expect(mockProcess.wasKilled(11111)).toBe(false);
    });
  });

  describe('killOrphanWorkers (static)', () => {
    it('should kill alive worker processes and return count', async () => {
      mockProcess.markAlive(1001);
      mockProcess.markAlive(1002);

      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [
          buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 1001 }),
          buildPersistedTerminalWorker({ id: 'w2', name: 'Term', pid: 1002 }),
        ],
        serverPid: 999,
      });

      const count = await SessionInitializationService.killOrphanWorkers(session, defaultResolveSpawnUsername);
      expect(count).toBe(2);
      expect(mockProcess.wasKilled(1001)).toBe(true);
      expect(mockProcess.wasKilled(1002)).toBe(true);
    });

    it('should skip git-diff workers', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [
          buildPersistedGitDiffWorker({ id: 'w1', name: 'Diff', baseCommit: 'abc123' }),
        ],
        serverPid: 999,
      });

      const count = await SessionInitializationService.killOrphanWorkers(session, defaultResolveSpawnUsername);
      expect(count).toBe(0);
    });

    it('should skip file-viewer workers by type, even a row that somehow carries a live pid', async () => {
      // A file-viewer row has no pid column of its own; the guard must not rely on that, so give
      // it one (assigned through a variable so the extra field is not a fresh-literal error).
      const viewerWithPid = { ...buildPersistedFileViewerWorker({ id: 'w1', name: 'Files' }), pid: 1001 };
      mockProcess.markAlive(1001);
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [viewerWithPid],
        serverPid: 999,
      });

      const count = await SessionInitializationService.killOrphanWorkers(session, defaultResolveSpawnUsername);
      expect(count).toBe(0);
      expect(mockProcess.wasKilled(1001)).toBe(false);
    });

    it('should skip workers with no pid', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [
          buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: null }),
        ],
        serverPid: 999,
      });

      const count = await SessionInitializationService.killOrphanWorkers(session, defaultResolveSpawnUsername);
      expect(count).toBe(0);
    });

    it('should skip workers whose process is already dead', async () => {
      // pid 2001 is not marked alive
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [
          buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 2001 }),
        ],
        serverPid: 999,
      });

      const count = await SessionInitializationService.killOrphanWorkers(session, defaultResolveSpawnUsername);
      expect(count).toBe(0);
      expect(mockProcess.wasKilled(2001)).toBe(false);
    });

    it('should return 0 for a session with no workers, without consulting killAsUser (non-elevated)', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        workers: [],
        serverPid: 999,
      });

      const calls: Array<[number, string, string | null | undefined]> = [];
      const fakeKillAsUser: typeof killAsUser = async (pid, signal, username) => {
        calls.push([pid, signal, username]);
        return okResult();
      };

      const count = await SessionInitializationService.killOrphanWorkers(
        session,
        defaultResolveSpawnUsername,
        { killAsUserImpl: fakeKillAsUser },
      );
      expect(count).toBe(0);
      expect(calls).toEqual([]);
    });

    // ============================================================
    // Elevated (multi-user) path — Issue #1197 Part A
    // ============================================================
    describe('elevated (multi-user mode)', () => {
      let originalAuthMode: string | undefined;

      beforeEach(() => {
        originalAuthMode = process.env.AUTH_MODE;
        process.env.AUTH_MODE = 'multi-user';
      });

      afterEach(() => {
        if (originalAuthMode === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthMode;
        }
      });

      function elevatedResolver(): (createdBy?: string) => Promise<string> {
        return async () => ELEVATED_TEST_USERNAME;
      }

      it('returns 0 for a session with no workers, and never calls killAsUser', async () => {
        expect(isMultiUserAuthMode()).toBe(true);
        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const calls: Array<[number, string, string | null | undefined]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal, username) => {
          calls.push([pid, signal, username]);
          return okResult();
        };

        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );
        expect(count).toBe(0);
        expect(calls).toEqual([]);
      });

      it('kills via a single elevated SIGTERM when killAsUser succeeds on the first attempt', async () => {
        // isProcessAlive is the mocked process-utils version -- a pid the
        // mock hasn't otherwise touched would read "dead" under the OLD
        // isProcessAlive semantics for a real EPERM (cross-user) case; here
        // markAlive stands in for "isProcessAlive now correctly reports
        // alive", so the pid actually reaches the kill attempt.
        mockProcess.markAlive(3001);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3001 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const calls: Array<[number, string, string | null | undefined]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal, username) => {
          calls.push([pid, signal, username]);
          return okResult({ exitCode: 0 });
        };

        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(count).toBe(1);
        expect(calls).toEqual([[3001, 'SIGTERM', ELEVATED_TEST_USERNAME]]);
        // Non-elevated processKill must NOT have been used for this pid.
        expect(mockProcess.wasKilled(3001)).toBe(false);
      });

      it('forwards an explicit timeoutMs to killAsUser (CodeRabbit R1-a: runAsUser sets no timer without it)', async () => {
        mockProcess.markAlive(3005);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3005 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const capturedOpts: Array<Parameters<typeof killAsUser>[3]> = [];
        const fakeKillAsUser: typeof killAsUser = async (_pid, _signal, _username, opts) => {
          capturedOpts.push(opts);
          return okResult({ exitCode: 0 });
        };

        await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(capturedOpts.length).toBe(1);
        expect(capturedOpts[0]?.timeoutMs).toBeGreaterThan(0);
        expect(typeof capturedOpts[0]?.timeoutMs).toBe('number');
      });

      it('treats a timed-out elevated SIGTERM as a failure and escalates to SIGKILL (timedOut polarity)', async () => {
        // exitCode is 0 here specifically to prove the timedOut check is
        // NOT redundant with the exitCode!==0 check -- a naive
        // implementation that only checked exitCode would treat this
        // (timedOut:true, exitCode:0) result as success and never escalate.
        mockProcess.markAlive(3006);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3006 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const calls: Array<[number, string]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal) => {
          calls.push([pid, signal]);
          if (signal === 'SIGTERM') {
            return okResult({ exitCode: 0, timedOut: true });
          }
          return okResult({ exitCode: 0, timedOut: false });
        };

        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(count).toBe(1);
        expect(calls).toEqual([
          [3006, 'SIGTERM'],
          [3006, 'SIGKILL'],
        ]);
      });

      it('falls back to elevated SIGKILL when the elevated SIGTERM attempt fails', async () => {
        mockProcess.markAlive(3002);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3002 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const calls: Array<[number, string, string | null | undefined]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal, username) => {
          calls.push([pid, signal, username]);
          if (signal === 'SIGTERM') {
            return okResult({ exitCode: 1, stderr: 'kill: permission denied' });
          }
          return okResult({ exitCode: 0 });
        };

        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(count).toBe(1);
        expect(calls).toEqual([
          [3002, 'SIGTERM', ELEVATED_TEST_USERNAME],
          [3002, 'SIGKILL', ELEVATED_TEST_USERNAME],
        ]);
      });

      it('tolerates a pid that already died between the isProcessAlive scan and the kill attempt (both elevated attempts fail)', async () => {
        // Simulates "process not found" reported by kill itself (e.g. the
        // pid exited in the window between the isProcessAlive check and the
        // kill invocation) -- both SIGTERM and SIGKILL report non-zero.
        mockProcess.markAlive(3003);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3003 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const fakeKillAsUser: typeof killAsUser = async () =>
          okResult({ exitCode: 1, stderr: 'kill: No such process' });

        let thrown: unknown;
        let count = -1;
        try {
          count = await SessionInitializationService.killOrphanWorkers(
            session,
            elevatedResolver(),
            { killAsUserImpl: fakeKillAsUser },
          );
        } catch (err) {
          thrown = err;
        }

        expect(thrown).toBeUndefined();
        expect(count).toBe(0);
      });

      it('mixed set: one already-dead (never attempted), one succeeds on first SIGTERM, one falls back to SIGKILL — count reflects only the 2 actually killed, no exception propagates', async () => {
        // pid 4001 is never marked alive -> isProcessAlive() false -> skipped.
        mockProcess.markAlive(4002);
        mockProcess.markAlive(4003);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Dead', agentId: 'claude-code', pid: 4001 }),
            buildPersistedAgentWorker({ id: 'w2', name: 'Succeeds', agentId: 'claude-code', pid: 4002 }),
            buildPersistedAgentWorker({ id: 'w3', name: 'Fallback', agentId: 'claude-code', pid: 4003 }),
          ],
          serverPid: 999,
          createdBy: 'user-1',
        });

        const calls: Array<[number, string]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal) => {
          calls.push([pid, signal]);
          if (pid === 4003 && signal === 'SIGTERM') {
            return okResult({ exitCode: 1, stderr: 'kill: permission denied' });
          }
          return okResult({ exitCode: 0 });
        };

        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          elevatedResolver(),
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(count).toBe(2);
        expect(calls).toEqual([
          [4002, 'SIGTERM'],
          [4003, 'SIGTERM'],
          [4003, 'SIGKILL'],
        ]);
        // pid 4001 (already dead) must never have reached killAsUser.
        expect(calls.some(([pid]) => pid === 4001)).toBe(false);
      });

      it('falls back to non-elevated processKill (and does not call killAsUser) when createdBy does not resolve to an elevated user', async () => {
        mockProcess.markAlive(3004);

        const session = buildPersistedQuickSession({
          id: 'session-1',
          locationPath: '/some/path',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 3004 }),
          ],
          serverPid: 999,
          // createdBy is set, but the injected resolver falls back to the
          // server's own username (legacy / unresolvable createdBy case).
          createdBy: 'unresolvable-user-id',
        });

        const calls: Array<[number, string, string | null | undefined]> = [];
        const fakeKillAsUser: typeof killAsUser = async (pid, signal, username) => {
          calls.push([pid, signal, username]);
          return okResult();
        };

        const serverUsername = os.userInfo().username;
        const count = await SessionInitializationService.killOrphanWorkers(
          session,
          async () => serverUsername, // resolver "fell back" to the server user
          { killAsUserImpl: fakeKillAsUser },
        );

        expect(count).toBe(1);
        expect(calls).toEqual([]);
        expect(mockProcess.wasKilled(3004)).toBe(true);
      });
    });
  });

  // ============================================================
  // sweepSessionProcesses (static) — Issue #1197 Part B
  // ============================================================
  describe('sweepSessionProcesses (static)', () => {
    it('resolves the spawn username and calls sweepImpl with (session.id, resolvedUsername)', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        createdBy: 'user-1',
      });

      const calls: Array<[string, string | null | undefined]> = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (
        sessionId,
        username,
      ) => {
        calls.push([sessionId, username]);
        return { killedCount: 0, raw: okResult() };
      };

      const count = await SessionInitializationService.sweepSessionProcesses(
        session,
        async (createdBy) => createdBy ?? 'server-user',
        { sweepImpl: fakeSweep },
      );

      expect(count).toBe(0);
      expect(calls).toEqual([['session-1', 'user-1']]);
    });

    it('accepts a bare { id, createdBy } (the live-session shape the deletion path passes)', async () => {
      const calls: Array<[string, string | null | undefined]> = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (sessionId, username) => {
        calls.push([sessionId, username]);
        return { killedCount: 2, raw: okResult() };
      };

      const count = await SessionInitializationService.sweepSessionProcesses(
        { id: 'live-1', createdBy: 'user-9' },
        async (createdBy) => `os-${createdBy}`,
        { sweepImpl: fakeSweep },
      );

      expect(count).toBe(2);
      expect(calls).toEqual([['live-1', 'os-user-9']]);
    });

    it('returns killedCount from a successful sweep', async () => {
      const session = buildPersistedQuickSession({ id: 'session-1', locationPath: '/some/path' });
      const fakeSweep: typeof sweepOrphanProcesses = async () => ({
        killedCount: 3,
        raw: okResult(),
      });

      const count = await SessionInitializationService.sweepSessionProcesses(
        session,
        async () => 'user',
        { sweepImpl: fakeSweep },
      );

      expect(count).toBe(3);
    });

    it('returns 0 and does not throw when the sweep reports a non-zero exit code', async () => {
      const session = buildPersistedQuickSession({ id: 'session-1', locationPath: '/some/path' });
      const fakeSweep: typeof sweepOrphanProcesses = async () => ({
        killedCount: 0,
        raw: okResult({ exitCode: 1, stderr: 'boom' }),
      });

      let thrown: unknown;
      let count = -1;
      try {
        count = await SessionInitializationService.sweepSessionProcesses(
          session,
          async () => 'user',
          { sweepImpl: fakeSweep },
        );
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeUndefined();
      expect(count).toBe(0);
    });

    it('returns 0 and does not throw when the sweep times out (timedOut takes precedence over a non-zero killedCount)', async () => {
      const session = buildPersistedQuickSession({ id: 'session-1', locationPath: '/some/path' });
      // killedCount:5 alongside timedOut:true is intentionally
      // contradictory-looking input -- proves the timedOut check is
      // consulted rather than blindly trusting a parsed killedCount,
      // mirroring killOrphanWorkers's analogous timedOut-polarity test.
      const fakeSweep: typeof sweepOrphanProcesses = async () => ({
        killedCount: 5,
        raw: okResult({ timedOut: true, exitCode: 0 }),
      });

      const count = await SessionInitializationService.sweepSessionProcesses(
        session,
        async () => 'user',
        { sweepImpl: fakeSweep },
      );

      expect(count).toBe(0);
    });

    it('returns 0 and does not throw when sweepImpl itself throws', async () => {
      const session = buildPersistedQuickSession({ id: 'session-1', locationPath: '/some/path' });
      const fakeSweep: typeof sweepOrphanProcesses = async () => {
        throw new Error('spawn failed');
      };

      let thrown: unknown;
      let count = -1;
      try {
        count = await SessionInitializationService.sweepSessionProcesses(
          session,
          async () => 'user',
          { sweepImpl: fakeSweep },
        );
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeUndefined();
      expect(count).toBe(0);
    });
  });

  // ============================================================
  // sweepSessionProcesses wiring at the initializeSessions /
  // cleanupOrphanProcesses call sites — Issue #1197 Part B
  // ============================================================
  describe('sweepSessionProcesses wiring (via initialize)', () => {
    it('calls sweepImpl once for a session with a dead serverPid (initializeSessions path)', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: 12345,
        createdBy: 'user-1',
      });
      // serverPid 12345 is dead (not marked alive)

      const calls: Array<[string, string | null | undefined]> = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (
        sessionId,
        username,
      ) => {
        calls.push([sessionId, username]);
        return { killedCount: 0, raw: okResult() };
      };

      const { service } = createService({ sessions: [session], sweepOrphanProcessesImpl: fakeSweep });
      await service.initialize();

      expect(calls).toEqual([['session-1', 'user-1']]);
    });

    it('calls sweepImpl once for an orphan session with a dead serverPid (cleanupOrphanProcesses path)', async () => {
      const orphanSession: PersistedSession = {
        id: 'orphan-1',
        type: 'worktree',
        locationPath: '/some/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        serverPid: 88888, // dead pid (not marked alive)
        pausedAt: '2024-01-01T01:00:00.000Z', // paused -> preserved by initializeSessions
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        createdBy: 'user-2',
      };

      const calls: Array<[string, string | null | undefined]> = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (
        sessionId,
        username,
      ) => {
        calls.push([sessionId, username]);
        return { killedCount: 0, raw: okResult() };
      };

      const { service } = createService({ sessions: [orphanSession], sweepOrphanProcessesImpl: fakeSweep });
      await service.initialize();

      expect(calls).toEqual([['orphan-1', 'user-2']]);
    });

    it('boundary: an empty session list results in zero sweepImpl calls', async () => {
      const calls: unknown[] = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (...args) => {
        calls.push(args);
        return { killedCount: 0, raw: okResult() };
      };

      const { service } = createService({ sessions: [], sweepOrphanProcessesImpl: fakeSweep });
      await service.initialize();

      expect(calls).toEqual([]);
    });

    it('boundary: sessions that never reach the orphan-worker-kill branch (live server, paused) result in zero sweepImpl calls', async () => {
      const liveSession = buildPersistedQuickSession({
        id: 'live-session',
        locationPath: '/some/path',
        serverPid: 55555,
      });
      mockProcess.markAlive(55555);

      const pausedSession = buildPersistedQuickSession({
        id: 'paused-session',
        locationPath: '/some/path',
        serverPid: null,
        pausedAt: '2024-01-01T01:00:00.000Z',
      });

      const calls: unknown[] = [];
      const fakeSweep: typeof sweepOrphanProcesses = async (...args) => {
        calls.push(args);
        return { killedCount: 0, raw: okResult() };
      };

      const { service } = createService({
        sessions: [liveSession, pausedSession],
        sweepOrphanProcessesImpl: fakeSweep,
      });
      await service.initialize();

      expect(calls).toEqual([]);
    });

    it('a non-zero-exit sweep result does not throw and does not abort session initialization', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: 12345,
      });

      const fakeSweep: typeof sweepOrphanProcesses = async () => ({
        killedCount: 0,
        raw: okResult({ exitCode: 1, stderr: 'sweep failed' }),
      });

      const { service } = createService({ sessions: [session], sweepOrphanProcessesImpl: fakeSweep });

      let thrown: unknown;
      let autoResumeIds: string[] = [];
      try {
        autoResumeIds = await service.initialize();
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeUndefined();
      expect(autoResumeIds).toContain('session-1');
    });

    it('a timed-out sweep result does not throw and does not abort session initialization', async () => {
      const session = buildPersistedQuickSession({
        id: 'session-1',
        locationPath: '/some/path',
        serverPid: 12345,
      });

      const fakeSweep: typeof sweepOrphanProcesses = async () => ({
        killedCount: 0,
        raw: okResult({ timedOut: true, exitCode: 137 }),
      });

      const { service } = createService({ sessions: [session], sweepOrphanProcessesImpl: fakeSweep });

      let thrown: unknown;
      let autoResumeIds: string[] = [];
      try {
        autoResumeIds = await service.initialize();
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeUndefined();
      expect(autoResumeIds).toContain('session-1');
    });
  });

  describe('initialize with empty data', () => {
    it('should handle empty session list without errors and return empty array', async () => {
      const { service } = createService({ sessions: [] });
      const autoResumeIds = await service.initialize();
      expect(autoResumeIds).toEqual([]);
    });

    it('should not throw when the fragmentation-report directory scan fails with a non-ENOENT error', async () => {
      // The one-time fragmentation report is best-effort and must never
      // surface a scan failure to the caller of initialize() — it logs a
      // warn and continues, regardless of the error's errno code.
      const readdirSpy = spyOn(fsPromises, 'readdir').mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
      try {
        const { service } = createService({ sessions: [] });
        const autoResumeIds = await service.initialize();
        expect(autoResumeIds).toEqual([]);
      } finally {
        readdirSpy.mockRestore();
      }
    });
  });

  describe('cleanupOrphanProcesses (via initialize)', () => {
    // cleanupOrphanProcesses removes a session that initializeSessions left
    // untouched (another live server owned it) and whose owner has died since.
    it('should delete orphan session without enqueueing cleanup job when dataScope is missing', async () => {
      // A worktree session whose owning server died, missing
      // dataScope (legacy/unbackfilled row). `cleanupOrphanProcesses` must
      // delete the DB row but must NOT enqueue a CLEANUP_SESSION_OUTPUTS
      // job — falling back to _quick/ would risk cross-scope deletion.
      const orphanWorktreeNoScope: PersistedSession = {
        id: 'orphan-worktree-no-scope',
        type: 'worktree',
        locationPath: '/some/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        serverPid: 88888, // dies between the two liveness checks
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        // dataScope intentionally undefined → orphan with no scope
      };

      const { service, sessionRepository, jobQueue } = createService({
        sessions: [orphanWorktreeNoScope],
      });

      killOwnerAfterFirstCheck(sessionRepository, 88888);

      // Sanity check — the session exists before initialize.
      expect(await sessionRepository.findById('orphan-worktree-no-scope')).not.toBeNull();

      await service.initialize();

      // The session must have been deleted from persistence.
      expect(await sessionRepository.findById('orphan-worktree-no-scope')).toBeNull();

      // No cleanup job may have been enqueued — we only seeded one session,
      // so zero calls confirms the scope-missing branch was taken.
      expect(jobQueue!.enqueue).not.toHaveBeenCalled();
    });

    it('should enqueue cleanup job for orphan session with valid dataScope', async () => {
      // Baseline: when the orphan has a valid scope, we DO enqueue cleanup.
      // This guards against the fix accidentally becoming a no-op.
      const orphanWithScope: PersistedSession = {
        id: 'orphan-with-scope',
        type: 'worktree',
        locationPath: '/some/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        serverPid: 77777, // dies between the two liveness checks
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        dataScope: 'repository',
        dataScopeSlug: 'my-repo',
      };

      const { service, sessionRepository, jobQueue } = createService({
        sessions: [orphanWithScope],
      });
      killOwnerAfterFirstCheck(sessionRepository, 77777);

      await service.initialize();

      // Session removed.
      expect(await sessionRepository.findById('orphan-with-scope')).toBeNull();
      // Cleanup enqueued with the scope payload.
      expect(jobQueue!.enqueue).toHaveBeenCalledTimes(1);
    });

    for (const [label, state] of [
      ['orphaned', { recoveryState: 'orphaned', orphanedAt: 1, orphanedReason: 'path_resolution_failed' }],
      ['paused', { pausedAt: '2024-01-01T01:00:00.000Z' }],
    ] as const) {
      it(`keeps a ${label} session with a dead serverPid: no delete, no pid signal, marker sweep still runs`, async () => {
        const session = buildPersistedQuickSession({
          id: `${label}-kept`,
          locationPath: '/some/path',
          serverPid: 88888, // dead
          workers: [buildPersistedAgentWorker({ id: 'w1', name: 'Agent', agentId: 'claude-code', pid: 1001 })],
          ...state,
        });
        mockProcess.markAlive(1001);
        const swept: string[] = [];
        const { service, sessionRepository, jobQueue } = createService({
          sessions: [session],
          sweepOrphanProcessesImpl: async (sessionId) => {
            swept.push(sessionId);
            return { killedCount: 0, raw: okResult() };
          },
        });

        await service.initialize();

        expect(await sessionRepository.findById(`${label}-kept`)).not.toBeNull();
        expect(mockProcess.getKilledPids()).toEqual([]);
        expect(jobQueue!.enqueue).not.toHaveBeenCalled();
        expect(swept).toEqual([`${label}-kept`]);
      });
    }
  });
});

describe('SessionInitializationService integration (real DB → mapper → service)', () => {
  let db: Kysely<Database>;
  let sessionRepository: SqliteSessionRepository;

  beforeEach(async () => {
    resetProcessMock();
    db = await createDatabaseForTest();
    sessionRepository = new SqliteSessionRepository(db);
  });

  afterEach(async () => {
    resetProcessMock();
    await db.destroy();
  });

  function createServiceWithRealRepo() {
    const jobQueue = createMockJobQueue();

    const service = new SessionInitializationService({
      sessionRepository,
      checkFolder: async () => ({ outcome: 'ok' }),
      isSessionInMemory: () => false,
      jobQueue,
      baseDirForPersistedSession: () => '/test/config/_quick',
      getServerPid: () => TEST_SERVER_PID,
      resolveSpawnUsername: async (createdBy) => createdBy ?? 'test-server-user',
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
    });

    return { service };
  }

  it('should not auto-resume a paused session read through real DB mapper (null→undefined conversion)', async () => {
    // Save a paused session via the real repository (writes server_pid=null, paused_at=timestamp to DB)
    const pausedSession = buildPersistedQuickSession({
      id: 'paused-via-db',
      locationPath: '/some/path',
      serverPid: null,
      pausedAt: '2024-01-01T01:00:00.000Z',
    });
    await sessionRepository.save(pausedSession);

    // Verify the DB mapper converts server_pid=null → serverPid=undefined
    const sessions = await sessionRepository.findAll();
    const loaded = sessions.find(s => s.id === 'paused-via-db');
    expect(loaded).toBeDefined();
    expect(loaded!.serverPid).toBeUndefined(); // DB mapper converts null → undefined
    expect(loaded!.pausedAt).toBe('2024-01-01T01:00:00.000Z');

    // Run initialization with the real repository — paused session must NOT be auto-resumed
    const { service } = createServiceWithRealRepo();
    const autoResumeIds = await service.initialize();

    expect(autoResumeIds).not.toContain('paused-via-db');

    // Session should still have pausedAt preserved
    const afterInit = await sessionRepository.findAll();
    const preserved = afterInit.find(s => s.id === 'paused-via-db');
    expect(preserved).toBeDefined();
    expect(preserved!.pausedAt).toBe('2024-01-01T01:00:00.000Z');
  });

  it('should auto-resume an active session with dead serverPid read through real DB mapper', async () => {
    // Save an active (non-paused) session with a dead serverPid
    const activeSession = buildPersistedQuickSession({
      id: 'active-via-db',
      locationPath: '/some/path',
      serverPid: 12345,
    });
    await sessionRepository.save(activeSession);
    // serverPid 12345 is dead (not marked alive)

    const { service } = createServiceWithRealRepo();
    const autoResumeIds = await service.initialize();

    expect(autoResumeIds).toContain('active-via-db');
  });

  describe('orphan detection', () => {
    function createServiceWithOrphanThrowingBaseDir(
      opts: { throwFor?: Set<string> } = {},
    ) {
      const jobQueue = createMockJobQueue();

      const service = new SessionInitializationService({
        sessionRepository,
        checkFolder: async () => ({ outcome: 'ok' }),
        isSessionInMemory: () => false,
          jobQueue,
        baseDirForPersistedSession: (persisted) => {
          if (opts.throwFor?.has(persisted.id)) {
            throw new InvalidSessionDataScopeError(
              `session ${persisted.id} has no persisted data scope`,
            );
          }
          return '/test/config/_quick';
        },
        getServerPid: () => TEST_SERVER_PID,
        resolveSpawnUsername: async (createdBy) => createdBy ?? 'test-server-user',
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
      });
      return { service };
    }

    it('marks sessions whose (scope, slug) cannot be resolved as orphaned', async () => {
      const session = buildPersistedQuickSession({
        id: 'orphan-candidate',
        locationPath: '/some/path',
        serverPid: null,
        pausedAt: '2024-01-01T01:00:00.000Z',
      });
      await sessionRepository.save(session);

      const { service } = createServiceWithOrphanThrowingBaseDir({
        throwFor: new Set(['orphan-candidate']),
      });
      await service.initialize();

      const persisted = await sessionRepository.findById('orphan-candidate');
      expect(persisted).not.toBeNull();
      expect(persisted!.recoveryState).toBe('orphaned');
      expect(persisted!.orphanedReason).toBe('path_resolution_failed');
      expect(persisted!.orphanedAt).toBeGreaterThan(0);
    });

    it('fragmentation report runs without throwing when directories are missing', async () => {
      // No _quick/outputs or outputs dirs exist in memfs; the report should
      // silently succeed rather than crashing startup.
      const session = buildPersistedQuickSession({
        id: 'healthy',
        locationPath: '/some/path',
      });
      await sessionRepository.save(session);

      const { service } = createServiceWithOrphanThrowingBaseDir();
      // If initialize() throws, this expect will fail. Reaching the assertion
      // demonstrates the fragmentation scan and orphan-detection steps both
      // completed without crashing.
      const autoResumeIds = await service.initialize();
      expect(Array.isArray(autoResumeIds)).toBe(true);
    });

    it('excludes orphaned sessions from auto-resume', async () => {
      // Seed an orphaned session with dead serverPid — would normally auto-resume.
      const session = buildPersistedQuickSession({
        id: 'orphaned-dead',
        locationPath: '/some/path',
        serverPid: 12345,
      });
      await sessionRepository.save(session);
      // Mark it orphaned directly in the DB so the detector's update is a no-op
      // for this session (the detector runs first and preserves the flag).
      await sessionRepository.update('orphaned-dead', {
        recoveryState: 'orphaned',
        orphanedAt: Date.now(),
        orphanedReason: 'path_resolution_failed',
      });
      // serverPid 12345 is dead (not marked alive).

      const { service } = createServiceWithOrphanThrowingBaseDir();
      const autoResumeIds = await service.initialize();

      expect(autoResumeIds).not.toContain('orphaned-dead');
    });
  });

  it('preserves designation and pending notification rows across initialize() (Issue 1762)', async () => {
    // Seed via the real repository (upsert path, unaffected by this bug)
    // plus raw inserts for the dependents -- same shapes as the
    // dependent-row-preservation tests in
    // sqlite-session-repository.test.ts case (a). Before Issue #2306's fix,
    // initialize() called sessionRepository.saveAll() internally, whose
    // DELETE-all-not-in-set contract cascade-deleted both rows below. It now
    // calls persistSessionsToSave(), which upserts via save() and never
    // deletes.
    const session = buildPersistedQuickSession({ id: 'sess-1762', locationPath: '/some/path' });
    await sessionRepository.save(session);

    await db
      .insertInto('repositories')
      .values({
        id: 'repo-1762',
        name: 'r',
        path: '/r',
      })
      .execute();
    await db
      .insertInto('repository_orchestrator_sessions')
      .values({ repository_id: 'repo-1762', session_id: 'sess-1762' })
      .execute();
    await db
      .insertInto('inbound_event_notifications')
      .values({
        id: 'notif-1762',
        job_id: 'job-1',
        session_id: 'sess-1762',
        worker_id: 'w-1',
        handler_id: 'h-1',
        event_type: 'ci:completed',
        event_summary: 's',
        status: 'pending',
        created_at: new Date().toISOString(),
        notified_at: null,
      })
      .execute();

    // Polarity: fails against the pre-fix saveAll() call (measured
    // 2026-09-20) -- initialize() used to call saveAll() at the end of
    // initializeSessions(), whose NOT-IN-the-saved-set delete cascaded
    // through both rows below (sess-1762 is in the saved set here, so this
    // is the NOT IN branch of saveAll's delete, not the whole-table delete --
    // see Issue #2306's own repro for that branch instead).
    const { service } = createServiceWithRealRepo();
    await service.initialize();

    const designation = await db
      .selectFrom('repository_orchestrator_sessions')
      .where('repository_id', '=', 'repo-1762')
      .where('session_id', '=', 'sess-1762')
      .selectAll()
      .executeTakeFirst();
    expect(designation).toBeDefined();

    const notification = await db
      .selectFrom('inbound_event_notifications')
      .where('id', '=', 'notif-1762')
      .selectAll()
      .executeTakeFirst();
    expect(notification?.status).toBe('pending');
  });

  // ============================================================
  // Issue #2306: findAll()-unreadable rows must survive initialize()
  // ============================================================

  it('T2: preserves an unreadable row when every readable session is without a folder', async () => {
    // The only session findAll() can see (the unreadable one is skipped
    // entirely) has a non-existent locationPath, so it is saved as paused on
    // its own. Nothing may be written that drops the unreadable row below.
    const pathMissingSession = buildPersistedQuickSession({
      id: 'path-missing-2306',
      locationPath: '/nonexistent/2306',
      serverPid: 12345, // dead
    });
    await sessionRepository.save(pathMissingSession);
    await seedUnreadableSession(db, 'unreadable-2306-trigger-b');

    const jobQueue = createMockJobQueue();
    const service = new SessionInitializationService({
      sessionRepository,
      checkFolder: async () => ({ outcome: 'missing' }),
      isSessionInMemory: () => false,
      jobQueue,
      baseDirForPersistedSession: () => '/test/config/_quick',
      getServerPid: () => TEST_SERVER_PID,
      resolveSpawnUsername: async (createdBy) => createdBy ?? 'test-server-user',
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
    });

    await service.initialize();

    expect((await sessionRepository.findById('path-missing-2306'))?.pausedAt).toBeDefined();

    // The unreadable row -- and its worker -- must survive.
    const row = await db
      .selectFrom('sessions')
      .where('id', '=', 'unreadable-2306-trigger-b')
      .selectAll()
      .executeTakeFirst();
    expect(row).toBeDefined();
    const workers = await db
      .selectFrom('workers')
      .where('session_id', '=', 'unreadable-2306-trigger-b')
      .selectAll()
      .execute();
    expect(workers).toHaveLength(1);
  });

  it('T5: preserves designation and pending notification rows for an unreadable session (Issue #2306 analog of Issue 1762)', async () => {
    // A sibling healthy session is required to actually exercise the bug:
    // if the unreadable session were the ONLY session, findAll() would
    // return [], so the pre-fix guard's `persistedSessions.length > 0`
    // would ALSO be false and saveAll() would never be called at all --
    // the bug wouldn't manifest regardless of fix/no-fix. With a healthy
    // sibling present, sessionsToSave = [healthy session] (trigger A,
    // non-empty), so pre-fix code calls saveAll([healthy]), whose NOT-IN
    // delete removes the unreadable session -- and, via FK cascade, the
    // designation and notification rows below -- exactly like Issue 1762.
    await sessionRepository.save(buildPersistedQuickSession({
      id: 'healthy-2306-siblings',
      locationPath: '/some/path',
    }));
    await seedUnreadableSession(db, 'unreadable-2306-siblings');

    await db
      .insertInto('repositories')
      .values({
        id: 'repo-2306',
        name: 'r',
        path: '/r',
      })
      .execute();
    await db
      .insertInto('repository_orchestrator_sessions')
      .values({ repository_id: 'repo-2306', session_id: 'unreadable-2306-siblings' })
      .execute();
    await db
      .insertInto('inbound_event_notifications')
      .values({
        id: 'notif-2306',
        job_id: 'job-2306',
        session_id: 'unreadable-2306-siblings',
        worker_id: 'w-2306',
        handler_id: 'h-2306',
        event_type: 'ci:completed',
        event_summary: 's',
        status: 'pending',
        created_at: new Date().toISOString(),
        notified_at: null,
      })
      .execute();

    const { service } = createServiceWithRealRepo();
    await service.initialize();

    const designation = await db
      .selectFrom('repository_orchestrator_sessions')
      .where('repository_id', '=', 'repo-2306')
      .where('session_id', '=', 'unreadable-2306-siblings')
      .selectAll()
      .executeTakeFirst();
    expect(designation).toBeDefined();

    const notification = await db
      .selectFrom('inbound_event_notifications')
      .where('id', '=', 'notif-2306')
      .selectAll()
      .executeTakeFirst();
    expect(notification?.status).toBe('pending');
  });
});

describe('SessionInitializationService orphan cleanup transaction (real DB, real JobQueue)', () => {
  let db: Kysely<Database>;
  let sessionRepository: SqliteSessionRepository;
  let jobQueue: RealJobQueue;

  // A statement issued on the shared connection from inside an open
  // transaction body never completes (single connection behind a mutex), so a
  // dropped executor shows up as 'hung' here instead of a failure message.
  const settle = <T>(p: Promise<T>): Promise<T | 'hung'> =>
    Promise.race([
      p,
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000)),
    ]);

  beforeEach(async () => {
    resetProcessMock();
    db = await createDatabaseForTest();
    sessionRepository = new SqliteSessionRepository(db);
    jobQueue = new RealJobQueue(db);
  });

  afterEach(async () => {
    resetProcessMock();
    // A dropped executor leaves the transaction open, and destroy() would wait on
    // it forever (bun cannot interrupt a never-settling await), hanging the run
    // instead of failing the test; bound it.
    await Promise.race([db.destroy(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  });

  function createService(options: { withDb: boolean }) {
    return new SessionInitializationService({
      sessionRepository,
      checkFolder: async () => ({ outcome: 'ok' }),
      isSessionInMemory: () => false,
      jobQueue,
      db: options.withDb ? db : null,
      baseDirForPersistedSession: () => '/test/config/_quick',
      getServerPid: () => TEST_SERVER_PID,
      resolveSpawnUsername: async (createdBy) => createdBy ?? 'test-server-user',
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
    });
  }

  // A quick session whose owning server is alive for initializeSessions (left
  // untouched) and dead for cleanupOrphanProcesses (removed).
  async function seedOrphan(id: string): Promise<void> {
    await sessionRepository.save(buildPersistedQuickSession({
      id,
      locationPath: '/some/path',
      serverPid: 88888,
    }));
    killOwnerAfterFirstCheck(sessionRepository, 88888);
  }

  async function cleanupJobTypes(): Promise<string[]> {
    const rows = await db.selectFrom('jobs').select('type').execute();
    return rows.map((r) => r.type);
  }

  it('deletes the row and enqueues exactly one cleanup job, waking the queue once after the delete', async () => {
    await seedOrphan('orphan-ok');
    const events: string[] = [];
    const realDelete = sessionRepository.delete.bind(sessionRepository);
    spyOn(sessionRepository, 'delete').mockImplementation(async (id, executor) => {
      await realDelete(id, executor);
      events.push('delete-resolved');
    });
    spyOn(jobQueue, 'wake').mockImplementation(() => { events.push('wake'); });

    expect(await settle(createService({ withDb: true }).initialize())).not.toBe('hung');

    expect(await sessionRepository.findById('orphan-ok')).toBeNull();
    expect(await cleanupJobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
    // An enqueue on a transaction emits nothing itself, so the single wake is
    // the post-commit one.
    expect(events).toEqual(['delete-resolved', 'wake']);
  });

  it('rolls the cleanup job back when the row delete fails (no job for a session that is still there)', async () => {
    await seedOrphan('orphan-delete-fails');
    spyOn(sessionRepository, 'delete').mockRejectedValue(new Error('injected delete failure'));

    expect(await settle(createService({ withDb: true }).initialize().catch((err: unknown) => err))).toEqual(new Error('injected delete failure'));

    expect(await sessionRepository.findById('orphan-delete-fails')).not.toBeNull();
    expect(await cleanupJobTypes()).toEqual([]);
  });

  it('keeps the row when the enqueue fails (the row is no longer deleted first)', async () => {
    await seedOrphan('orphan-enqueue-fails');
    spyOn(jobQueue, 'enqueue').mockRejectedValue(new Error('injected enqueue failure'));

    expect(await settle(createService({ withDb: true }).initialize().catch((err: unknown) => err))).toEqual(new Error('injected enqueue failure'));

    expect(await sessionRepository.findById('orphan-enqueue-fails')).not.toBeNull();
    expect(await cleanupJobTypes()).toEqual([]);
  });

  it('without an injected database falls back to the two separate writes and warns', async () => {
    await seedOrphan('orphan-no-db');
    const warnSpy = spyOn(rootLogger, 'warn');
    // An earlier file's unrestored spy on the same method is returned as-is with
    // its accumulated calls; count only the calls made from here.
    warnSpy.mockClear();
    try {
      await createService({ withDb: false }).initialize();

      expect(await sessionRepository.findById('orphan-no-db')).toBeNull();
      expect(await cleanupJobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
      const fallbackWarns = warnSpy.mock.calls.filter((call) =>
        JSON.stringify(call).includes('not atomic'),
      );
      expect(fallbackWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // ============================================================
  // Issue #2306: findAll()-unreadable rows must survive
  // persistSessionsToSave() on both db-presence branches (trigger A:
  // sessionsToSave non-empty, the saveAll NOT-IN-delete branch pre-fix)
  // ============================================================

  it('T1: preserves an unreadable row and its worker when saved through the db-transaction branch', async () => {
    await sessionRepository.save(buildPersistedQuickSession({
      id: 'healthy-2306-a',
      locationPath: '/some/path',
    }));
    await seedUnreadableSession(db, 'unreadable-2306-a');

    await createService({ withDb: true }).initialize();

    const row = await db
      .selectFrom('sessions')
      .where('id', '=', 'unreadable-2306-a')
      .selectAll()
      .executeTakeFirst();
    expect(row).toBeDefined();
    const workers = await db
      .selectFrom('workers')
      .where('session_id', '=', 'unreadable-2306-a')
      .selectAll()
      .execute();
    expect(workers).toHaveLength(1);
  });

  it('T3: preserves the same scenario when saved through the no-shared-executor branch (db absent)', async () => {
    await sessionRepository.save(buildPersistedQuickSession({
      id: 'healthy-2306-b',
      locationPath: '/some/path',
    }));
    await seedUnreadableSession(db, 'unreadable-2306-b');

    await createService({ withDb: false }).initialize();

    const row = await db
      .selectFrom('sessions')
      .where('id', '=', 'unreadable-2306-b')
      .selectAll()
      .executeTakeFirst();
    expect(row).toBeDefined();
    const workers = await db
      .selectFrom('workers')
      .where('session_id', '=', 'unreadable-2306-b')
      .selectAll()
      .execute();
    expect(workers).toHaveLength(1);
  });
});
