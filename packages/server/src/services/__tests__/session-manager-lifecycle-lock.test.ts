/**
 * Topic-split test for `SessionManager` (Issue #2390): the thin delegation
 * wrappers `acquireSessionLifecycleLock` / `releaseSessionLifecycleLock` /
 * `resumeSessionAsConversionContinuation` around `SessionPauseResumeService`'s
 * shared lifecycle lock.
 *
 * `session-pause-resume-service.test.ts` exhaustively covers the lock's own
 * semantics (acquire/peek/release, the holder discriminator, the ordinary
 * resume guard). This file proves only that `SessionManager`'s three public
 * methods actually delegate to the SAME `SessionPauseResumeService` instance
 * the manager constructs internally -- not an independent lock -- by driving
 * the lock through these methods and observing its effect on the manager's
 * own `resumeSession` (the ordinary guarded path).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JobQueue } from '../../jobs/index.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { createTestSessionRepository } from '../../__tests__/utils/test-session-repository.js';
import { UsernameLookupService, type UsernameLookup } from '../username-lookup.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import type { AuthUser } from '@agent-console/shared';
import type { SessionRepository } from '../../repositories/session-repository.js';
import type { sweepOrphanProcesses } from '../orphan-process-sweeper.js';
import * as fs from 'node:fs';
import { SessionLifecycleBusyError } from '../../lib/errors.js';
import { getRepositoriesDir } from '../../lib/config.js';
import { deleteWorktree, type DeleteWorktreeDeps } from '../worktree-deletion-service.js';

const TEST_CONFIG_DIR = '/test/config';

// Keeps every deletion off the real `/proc` scan.
const noopSweepOrphanProcessesImpl: typeof sweepOrphanProcesses = async () => ({
  killedCount: 0,
  raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
});

let testJobQueue: JobQueue | null = null;
const ptyFactory = createMockPtyFactory(10000);
let importCounter = 0;
let agentManager: AgentManager;

describe('SessionManager lifecycle-lock delegation (Issue #2390)', () => {
  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');
    testJobQueue = new JobQueue(getDatabase());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();
    resetGitMocks();

    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
  });

  afterEach(async () => {
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }
    await closeDatabase();
    cleanupMemfs();
  });

  const mockPathExists = async (_path: string): Promise<boolean> => true;

  async function getSessionManager(sessionRepository?: SessionRepository) {
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    return module.SessionManager.create({
      sessionRepository: sessionRepository ?? (await createTestSessionRepository()),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: mockPathExists,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
    });
  }

  async function getSessionManagerWithUsernameLookup(usernameLookup: UsernameLookup) {
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    return module.SessionManager.create({
      sessionRepository: await createTestSessionRepository(),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: mockPathExists,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
      usernameLookup,
    });
  }

  /** A fully typed UserRepository whose only live method is `findById`; every other method fails loudly if reached. */
  function createStubUserRepository(findById: (id: string) => Promise<AuthUser | null>): UserRepository {
    return {
      async upsertByOsUid(): Promise<AuthUser> {
        throw new Error('upsertByOsUid not used by this test');
      },
      findById,
      async findByUsername() { return null; },
      async findAll() { return []; },
      async getOsUidById(): Promise<number | null | undefined> {
        throw new Error('getOsUidById not used by this test');
      },
      async refreshOsIdentity(): Promise<AuthUser> {
        throw new Error('refreshOsIdentity not used by this test');
      },
      async getPreferences(): Promise<null> {
        return null;
      },
      async setPreferences(): Promise<boolean> {
        return true;
      },
    };
  }

  it(
    'acquireSessionLifecycleLock returns true the first time, and the SAME manager\'s ordinary ' +
      'resumeSession is then rejected (session_busy) while the lock is held -- proving the lock these ' +
      'methods manipulate is the SAME lock resumeSession\'s guard checks',
    async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await manager.pauseSession(session.id, 'user');
      expect(manager.getSession(session.id)).toBeUndefined();

      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
      // A second acquire while the first is still held must fail -- the same
      // compare-and-set the ownership-conversion service relies on.
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(false);

      const ptyCountBefore = ptyFactory.instances.length;
      await expect(manager.resumeSession(session.id)).rejects.toMatchObject({ code: 'session_busy' });
      // Rejected before any PTY was spawned.
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
      // The session was never put back in memory by the rejected resume.
      expect(manager.getSession(session.id)).toBeUndefined();
    },
  );

  it('isConverting is true only while a conversion holds the lock', async () => {
    const manager = await getSessionManager();
    const sessionId = 'session-is-converting';

    expect(manager.isConverting(sessionId)).toBe(false);
    for (const holder of ['prepare', 'parameters'] as const) {
      expect(manager.acquireSessionLifecycleLock(sessionId, holder)).toBe(true);
      expect(manager.isConverting(sessionId)).toBe(false);
      manager.releaseSessionLifecycleLock(sessionId);
    }

    expect(manager.acquireSessionLifecycleLock(sessionId, 'conversion')).toBe(true);
    expect(manager.isConverting(sessionId)).toBe(true);
    manager.releaseSessionLifecycleLock(sessionId);
    expect(manager.isConverting(sessionId)).toBe(false);
  });

  it('releaseLifecycleLock lets a subsequent acquireSessionLifecycleLock (and ordinary resumeSession) succeed again', async () => {
    const manager = await getSessionManager();
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature-branch',
      agentId: 'claude-code',
    });
    await manager.pauseSession(session.id, 'user');

    expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
    manager.releaseSessionLifecycleLock(session.id);

    // The lock is free again: a fresh acquire succeeds...
    expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
    manager.releaseSessionLifecycleLock(session.id);

    // ...and so does the ordinary guarded resume, once nothing holds the lock.
    const resumed = await manager.resumeSession(session.id);
    expect(resumed).not.toBeNull();
    expect(resumed?.session.id).toBe(session.id);
    expect(manager.getSession(session.id)).toBeDefined();
  });

  it(
    'resumeSessionAsConversionContinuation resumes a paused session while the manager itself holds ' +
      'the lock -- it does NOT get rejected by the lock it itself holds (the #2390 fix: before it, ' +
      'this call site routed through the ordinary guarded resumeSession and WOULD have been rejected as busy)',
    async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await manager.pauseSession(session.id, 'user');
      expect(manager.getSession(session.id)).toBeUndefined();

      // Simulate the ownership-conversion service's own step 6: it already
      // holds the lock for the whole duration of its run.
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);

      const ptyCountBefore = ptyFactory.instances.length;
      const result = await manager.resumeSessionAsConversionContinuation(session.id);

      expect(result).not.toBeNull();
      expect(result?.session.id).toBe(session.id);
      expect(manager.getSession(session.id)).toBeDefined();
      expect(ptyFactory.instances.length).toBeGreaterThan(ptyCountBefore);

      manager.releaseSessionLifecycleLock(session.id);
    },
  );

  it(
    'resumeSessionAsConversionContinuation primes the username cache, so the returned session ' +
      "carries createdByUsername even when this process's cache never saw the owner before " +
      '(CodeRabbit finding on PR #2401: the continuation skipped the same prime ordinary ' +
      'resumeSession already does)',
    async () => {
      const findByIdCalls: string[] = [];
      const stubUserRepo = createStubUserRepository(async (id) => {
        findByIdCalls.push(id);
        return id === 'user-alice-uuid' ? { id, username: 'alice', homeDir: '/home/alice' } : null;
      });

      // managerA creates and pauses the session WITHOUT a real username
      // lookup wired (the default NULL_USERNAME_LOOKUP no-ops on priming),
      // so nothing ever caches a username for 'user-alice-uuid' here.
      const managerA = await getSessionManager();
      const session = await managerA.createSession(
        {
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        },
        { createdBy: 'user-alice-uuid' },
      );
      await managerA.pauseSession(session.id, 'user');

      // managerB is a FRESH SessionManager instance (as if this were a new
      // server process) with a real UsernameLookupService whose cache has
      // never seen this owner, reading the SAME persisted session.
      const usernameLookup = new UsernameLookupService(stubUserRepo);
      const managerB = await getSessionManagerWithUsernameLookup(usernameLookup);

      const result = await managerB.resumeSessionAsConversionContinuation(session.id);

      expect(result).not.toBeNull();
      expect(findByIdCalls).toContain('user-alice-uuid');
      expect(result?.session.createdByUsername).toBe('alice');
    },
  );

  describe('the conversion prepare step', () => {
    const PREPARE = { startedAt: 'x', workerId: 'w', wakeupCount: 0, runProcessCount: 0, ready: false };

    async function managerWithSession() {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      return { manager, session };
    }

    it('a lock held for a prepare answers a live session and refuses to resume a paused one', async () => {
      const { manager, session } = await managerWithSession();

      expect(manager.acquireSessionLifecycleLock(session.id, 'prepare')).toBe(true);
      expect((await manager.resumeSession(session.id))?.session.id).toBe(session.id);
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(false);
      await expect(manager.deleteSession(session.id)).rejects.toBeInstanceOf(SessionLifecycleBusyError);
      await manager.pauseSession(session.id, 'user');
      await expect(manager.resumeSession(session.id)).rejects.toMatchObject({ code: 'session_busy' });
    });

    it('puts the prepare state on the session, running or paused', async () => {
      const { manager, session } = await managerWithSession();
      expect(session.prepareForConversion).toBeNull();
      manager.setConversionPrepare({ read: (id) => (id === session.id ? PREPARE : null), forget: () => {}, recipient: () => null, workerEnded: () => {} });

      expect(manager.getSession(session.id)?.prepareForConversion).toEqual(PREPARE);
      await manager.pauseSession(session.id, 'user');
      expect((await manager.getPersistedSession(session.id))?.prepareForConversion).toEqual(PREPARE);
    });

    it('broadcasts a running session as updated and a paused one as paused', async () => {
      const { manager, session } = await managerWithSession();
      const broadcasts: string[] = [];
      manager.setSessionLifecycleCallbacks({
        onSessionUpdated: (s) => broadcasts.push(`updated:${s.id}`),
        onSessionPaused: (s) => broadcasts.push(`paused:${s.id}`),
      });

      await manager.broadcastSession(session.id);
      expect(broadcasts).toEqual([`updated:${session.id}`]);
      await manager.pauseSession(session.id, 'user');
      broadcasts.length = 0;
      await manager.broadcastSession(session.id);
      expect(broadcasts).toEqual([`paused:${session.id}`]);
    });

    it('forgets the entry of a deleted session only', async () => {
      const { manager, session } = await managerWithSession();
      const forgotten: string[] = [];
      manager.setConversionPrepare({ read: () => null, forget: (id) => forgotten.push(id), recipient: () => null, workerEnded: () => {} });

      expect(await manager.deleteSession('no-such-session')).toBe(false);
      expect(forgotten).toEqual([]);
      expect(await manager.deleteSession(session.id)).toBe(true);
      expect(forgotten).toEqual([session.id]);
    });
  });
  /** A paused session and the repository its row is in. */
  async function pausedSession() {
    const sessionRepository = await createTestSessionRepository();
    const manager = await getSessionManager(sessionRepository);
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature-branch',
      agentId: 'claude-code',
    });
    await manager.pauseSession(session.id, 'user');
    const row = async () => (await sessionRepository.findById(session.id))!;
    return { manager, sessionRepository, sessionId: session.id, row };
  }

  it('resumes by itself only a session whose stored pause is the server\'s, and a later pause is a person\'s', async () => {
    const { manager, sessionRepository, sessionId, row } = await pausedSession();
    expect((await row()).pausedOrigin).toBe('user');
    expect(await manager.resumeSessionPausedByServer(sessionId)).toBeNull();
    expect(manager.getSession(sessionId)).toBeUndefined();

    await sessionRepository.update(sessionId, { pause: { pausedAt: (await row()).pausedAt!, origin: 'server' } });
    expect(await manager.resumeSessionPausedByServer(sessionId)).not.toBeNull();
    expect(manager.getSession(sessionId)).toBeDefined();
    expect((await row()).pausedAt).toBeUndefined();
    expect((await row()).pausedOrigin).toBeUndefined();

    await manager.pauseSession(sessionId, 'user');
    expect((await row()).pausedOrigin).toBe('user');
  });

  it('acts on a stopped session only while no operation holds it', async () => {
    const { manager, sessionRepository, sessionId, row } = await pausedSession();
    await sessionRepository.update(sessionId, { pause: null, serverPid: null });
    const ptyCount = ptyFactory.instances.length;

    manager.acquireSessionLifecycleLock(sessionId, 'conversion');
    expect(manager.mayTouchStoppedSession(sessionId)).toBe(false);
    expect(await manager.markSessionPausedByServer(sessionId)).toBe(false);
    expect((await row()).pausedAt).toBeUndefined();

    manager.releaseSessionLifecycleLock(sessionId);
    expect(manager.mayTouchStoppedSession(sessionId)).toBe(true);
    expect(await manager.markSessionPausedByServer(sessionId)).toBe(true);
    expect((await row()).pausedOrigin).toBe('server');

    manager.acquireSessionLifecycleLock(sessionId, 'conversion');
    expect(await manager.resumeSessionPausedByServer(sessionId)).toBeNull();
    expect(ptyFactory.instances.length).toBe(ptyCount);
  });

  it('may not touch a running session, nor any once the manager is disposed', async () => {
    const { manager, sessionId } = await pausedSession();
    await manager.resumeSession(sessionId);
    expect(manager.mayTouchStoppedSession(sessionId)).toBe(false);

    await manager.pauseSession(sessionId, 'user');
    manager.dispose();
    expect(manager.mayTouchStoppedSession(sessionId)).toBe(false);
  });

});

describe('SessionManager deletion and the lifecycle lock (Issue #2421)', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    testJobQueue = new JobQueue(getDatabase());
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }
    await closeDatabase();
    cleanupMemfs();
  });

  /** A one-shot gate: `wait()` parks the first caller after `arm()` until `release()`. */
  function createGate() {
    let armed = false;
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    return {
      arm: () => { armed = true; },
      entered: entered.promise,
      release: () => released.resolve(),
      wait: async () => {
        if (!armed) return;
        armed = false;
        entered.resolve();
        await released.promise;
      },
    };
  }

  /** A real manager whose path check and repository writes call the given hooks first. */
  async function createHarness() {
    const hooks: {
      pathExists?: () => Promise<void>;
      save?: () => Promise<void>;
      delete?: () => Promise<void>;
      update?: () => Promise<void>;
      restorePause?: () => Promise<void>;
    } = {};
    const sessionRepository = await createTestSessionRepository();
    const realSave = sessionRepository.save.bind(sessionRepository);
    sessionRepository.save = async (...args) => {
      await hooks.save?.();
      await realSave(...args);
    };
    const realDelete = sessionRepository.delete.bind(sessionRepository);
    let deleteCalls = 0;
    sessionRepository.delete = async (...args) => {
      deleteCalls += 1;
      await hooks.delete?.();
      await realDelete(...args);
    };
    const realUpdate = sessionRepository.update.bind(sessionRepository);
    sessionRepository.update = async (...args) => {
      await hooks.update?.();
      return realUpdate(...args);
    };
    const realRestorePause = sessionRepository.restorePause.bind(sessionRepository);
    sessionRepository.restorePause = async (...args) => {
      await hooks.restorePause?.();
      return realRestorePause(...args);
    };
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const manager = await module.SessionManager.create({
      sessionRepository,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => {
        await hooks.pathExists?.();
        return true;
      },
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
    });
    return { manager, sessionRepository, hooks, deleteCalls: () => deleteCalls };
  }

  type Harness = Awaited<ReturnType<typeof createHarness>>;

  async function createSession(harness: Harness, locationPath = '/test/path'): Promise<string> {
    const session = await harness.manager.createSession({
      type: 'worktree',
      locationPath,
      repositoryId: 'repo-1',
      worktreeId: 'feature-branch',
      agentId: 'claude-code',
    });
    return session.id;
  }

  async function createPausedSession(harness: Harness, locationPath?: string): Promise<string> {
    const id = await createSession(harness, locationPath);
    await harness.manager.pauseSession(id, 'user');
    return id;
  }

  /** The lock is free when an exclusive holder can take it. */
  function expectLockFree(harness: Harness, id: string): void {
    expect(harness.manager.acquireSessionLifecycleLock(id)).toBe(true);
    harness.manager.releaseSessionLifecycleLock(id);
  }

  for (const gateAt of ['before-memory', 'before-save'] as const) {
    it(`a delete that reports success leaves no row and no live session (resume parked ${gateAt})`, async () => {
      const harness = await createHarness();
      const { manager, sessionRepository } = harness;
      const sessionId = await createPausedSession(harness);
      const gate = createGate();
      harness.hooks[gateAt === 'before-memory' ? 'pathExists' : 'save'] = gate.wait;

      gate.arm();
      const resume = manager.resumeSession(sessionId);
      await gate.entered;
      const [deletion] = await Promise.allSettled([manager.forceDeleteSession(sessionId)]);
      gate.release();
      await resume;

      if (deletion.status === 'fulfilled') {
        expect(await sessionRepository.findById(sessionId)).toBeNull();
        expect(manager.getSession(sessionId)).toBeUndefined();
      }
      expect(deletion).toMatchObject({ status: 'rejected', reason: { code: 'session_lifecycle_busy', statusCode: 409 } });

      // The retry, once the resume has finished, deletes it for good.
      expect(await manager.forceDeleteSession(sessionId)).toBe(true);
      expect(await sessionRepository.findById(sessionId)).toBeNull();
      expect(manager.getSession(sessionId)).toBeUndefined();
    });
  }

  const ENTRIES = ['deleteSession', 'forceDeleteSession'] as const;

  for (const entry of ENTRIES) {
    for (const holder of ['resume', 'conversion'] as const) {
      for (const state of ['in-memory', 'persisted-only'] as const) {
        it(`${entry} is refused while '${holder}' holds the lock of a ${state} session`, async () => {
          const harness = await createHarness();
          const { manager, sessionRepository } = harness;
          const sessionId = state === 'in-memory' && holder === 'conversion'
            ? await createSession(harness)
            : await createPausedSession(harness);

          const gate = createGate();
          let resume: Promise<unknown> | undefined;
          if (holder === 'conversion') {
            expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
          } else {
            // Parked before the save the session is already in memory; before the path check it is not.
            harness.hooks[state === 'in-memory' ? 'save' : 'pathExists'] = gate.wait;
            gate.arm();
            resume = manager.resumeSession(sessionId);
            await gate.entered;
          }
          expect(manager.getSession(sessionId) !== undefined).toBe(state === 'in-memory');

          await expect(manager[entry](sessionId)).rejects.toBeInstanceOf(SessionLifecycleBusyError);
          expect(await sessionRepository.findById(sessionId)).not.toBeNull();
          expect(manager.getSession(sessionId) !== undefined).toBe(state === 'in-memory');
          expect(harness.deleteCalls()).toBe(0);

          gate.release();
          await resume;
        });
      }
    }

    it(`${entry} releases the lock after a successful delete`, async () => {
      const harness = await createHarness();
      const sessionId = entry === 'deleteSession' ? await createSession(harness) : await createPausedSession(harness);

      expect(await harness.manager[entry](sessionId)).toBe(true);

      expectLockFree(harness, sessionId);
    });

    it(`${entry} releases the lock after a delete that throws`, async () => {
      const harness = await createHarness();
      const sessionId = entry === 'deleteSession' ? await createSession(harness) : await createPausedSession(harness);
      harness.hooks.delete = async () => { throw new Error('injected delete failure'); };

      await expect(harness.manager[entry](sessionId)).rejects.toThrow('injected delete failure');

      expectLockFree(harness, sessionId);
    });

    it(`resume and conversion are refused while ${entry} is in flight`, async () => {
      const harness = await createHarness();
      const { manager } = harness;
      const sessionId = entry === 'deleteSession' ? await createSession(harness) : await createPausedSession(harness);
      const gate = createGate();
      harness.hooks.delete = gate.wait;
      gate.arm();
      const deletion = manager[entry](sessionId);
      await gate.entered;
      expect(manager.getSession(sessionId)).toBeUndefined();
      const ptyCount = ptyFactory.instances.length;

      await expect(manager.resumeSession(sessionId)).rejects.toMatchObject({ code: 'session_busy' });
      expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(false);
      expect(ptyFactory.instances.length).toBe(ptyCount);

      gate.release();
      expect(await deletion).toBe(true);
    });

    it(`two concurrent ${entry} calls are joined, and the lock is held until the run ends`, async () => {
      const harness = await createHarness();
      const { manager } = harness;
      const sessionId = entry === 'deleteSession' ? await createSession(harness) : await createPausedSession(harness);
      const gate = createGate();
      harness.hooks.delete = gate.wait;
      gate.arm();

      const first = manager[entry](sessionId);
      const second = manager[entry](sessionId);
      await gate.entered;
      expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(false);
      gate.release();

      expect(await Promise.all([first, second])).toEqual([true, true]);
      expect(harness.deleteCalls()).toBe(1);
      expectLockFree(harness, sessionId);
    });
  }

  // Deletions made by the lock holder itself: they remove the session from
  // memory only and must not be refused by their own holder's lock.
  for (const failure of ['activation', 'persist'] as const) {
    for (const holder of ['resume', 'conversion'] as const) {
      it(`a ${holder} whose ${failure} fails still removes the session from memory and leaves it paused`, async () => {
        const harness = await createHarness();
        const { manager, sessionRepository } = harness;
        const sessionId = await createPausedSession(harness);
        if (failure === 'activation') {
          ptyFactory.spawn.mockImplementationOnce(() => { throw new Error('injected spawn failure'); });
        } else {
          harness.hooks.save = async () => { throw new Error('injected save failure'); };
        }
        let deletionRefusedDuringRollback: boolean | undefined;
        harness.hooks.restorePause = async () => {
          deletionRefusedDuringRollback = !manager.acquireSessionDeletionLock(sessionId);
        };

        if (holder === 'resume') {
          await expect(manager.resumeSession(sessionId)).rejects.toMatchObject({ code: 'session_start_failed' });
        } else {
          expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
          expect(await manager.resumeSessionAsConversionContinuation(sessionId)).toBeNull();
          manager.releaseSessionLifecycleLock(sessionId);
        }

        expect(deletionRefusedDuringRollback).toBe(true);
        expect(manager.getSession(sessionId)).toBeUndefined();
        expect((await sessionRepository.findById(sessionId))?.pausedAt).toBeTruthy();
        expectLockFree(harness, sessionId);
      });
    }
  }

  it('a pause under a conversion lock removes the session from memory, and the conversion can resume it (its rollback sequence)', async () => {
    const harness = await createHarness();
    const { manager, sessionRepository } = harness;
    const sessionId = await createSession(harness);
    expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);

    expect((await manager.pauseSession(sessionId, 'user')).paused).toBe(true);
    expect(manager.getSession(sessionId)).toBeUndefined();
    expect((await sessionRepository.findById(sessionId))?.pausedAt).toBeTruthy();

    expect(await manager.resumeSessionAsConversionContinuation(sessionId)).not.toBeNull();
    expect(manager.getSession(sessionId)).toBeDefined();
    manager.releaseSessionLifecycleLock(sessionId);
  });

  describe('worktree deletion', () => {
    const repoPath = () => `${getRepositoriesDir()}/my-repo`;
    const worktreePath = () => `${repoPath()}/worktrees/wt-1`;

    /** `deleteWorktree` over the real manager; removal deletes the directory. */
    function worktreeDeps(harness: Harness, registered: boolean) {
      const removals: string[] = [];
      const remove = async (path: string) => {
        removals.push(path);
        fs.rmSync(path, { recursive: true, force: true });
      };
      const deps: DeleteWorktreeDeps = {
        worktreeService: {
          isWorktreeOf: async () => true,
          listWorktrees: async () => ({ worktrees: [], pathStatus: 'ok' }),
          executeHookCommand: async () => ({ success: true }),
          removeWorktree: async (_repo, path) => {
            await remove(path);
            return { success: true };
          },
          removeOrphanedWorktree: async (path) => { await remove(path); },
        },
        sessionManager: harness.manager,
        repositoryManager: {
          getRepository: () => (registered ? { name: 'my-repo', path: repoPath() } : undefined),
        },
        findOpenPullRequest: async () => null,
        getCurrentBranch: async () => 'feature-1',
      };
      return { deps, removals };
    }

    for (const registered of [true, false]) {
      const label = registered ? 'registered repository' : 'unregistered repository';

      it(`refuses while a resume is in flight and leaves the worktree directory (${label}); succeeds afterwards`, async () => {
        const harness = await createHarness();
        const { manager, sessionRepository } = harness;
        fs.mkdirSync(worktreePath(), { recursive: true });
        // A second session at the path: its lock, taken first, must be given back.
        const liveId = await createSession(harness, worktreePath());
        const sessionId = await createPausedSession(harness, worktreePath());
        const gate = createGate();
        harness.hooks.pathExists = gate.wait;
        gate.arm();
        const resume = manager.resumeSession(sessionId);
        await gate.entered;
        const { deps, removals } = worktreeDeps(harness, registered);
        const params = { repoId: 'repo-1', worktreePath: worktreePath(), force: true };

        const refused = await deleteWorktree(params, deps);

        expect(refused).toMatchObject({ success: false, errorType: 'conflict' });
        expect(removals).toEqual([]);
        expect(fs.existsSync(worktreePath())).toBe(true);
        expectLockFree(harness, liveId);

        gate.release();
        await resume;
        const retried = await deleteWorktree(params, deps);

        expect(retried.success).toBe(true);
        expect(retried.sessionDeleteError).toBeUndefined();
        expect(fs.existsSync(worktreePath())).toBe(false);
        expect(await sessionRepository.findById(sessionId)).toBeNull();
        expect(await sessionRepository.findById(liveId)).toBeNull();
        expectLockFree(harness, sessionId);
        expectLockFree(harness, liveId);
      });

      it(`refuses when a resume puts the session into memory while the paused list is being read (${label})`, async () => {
        const harness = await createHarness();
        const { manager, sessionRepository } = harness;
        fs.mkdirSync(worktreePath(), { recursive: true });
        const sessionId = await createPausedSession(harness, worktreePath());
        // The resume parks at its save: the session is in memory and the lock is held.
        const gate = createGate();
        harness.hooks.save = gate.wait;
        let resume: Promise<unknown> | undefined;
        const readPaused = manager.getAllPausedSessions.bind(manager);
        manager.getAllPausedSessions = async () => {
          if (!resume) {
            gate.arm();
            resume = manager.resumeSession(sessionId);
            await gate.entered;
          }
          return readPaused();
        };
        const { deps, removals } = worktreeDeps(harness, registered);

        const result = await deleteWorktree({ repoId: 'repo-1', worktreePath: worktreePath(), force: true }, deps);

        expect(resume).toBeDefined();
        expect(result).toMatchObject({ success: false, errorType: 'conflict' });
        expect(removals).toEqual([]);
        expect(fs.existsSync(worktreePath())).toBe(true);
        expect(manager.getSession(sessionId)).toBeDefined();
        expect(await sessionRepository.findById(sessionId)).not.toBeNull();

        gate.release();
        await resume;
      });
    }
  });
});
