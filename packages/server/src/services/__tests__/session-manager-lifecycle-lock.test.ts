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

const TEST_CONFIG_DIR = '/test/config';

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

  async function getSessionManager() {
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
    });
  }

  it(
    'acquireSessionLifecycleLock returns true the first time, and the SAME manager\'s ordinary ' +
      'resumeSession is then rejected (null) while the lock is held -- proving the lock these ' +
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
      await manager.pauseSession(session.id);
      expect(manager.getSession(session.id)).toBeUndefined();

      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
      // A second acquire while the first is still held must fail -- the same
      // compare-and-set the ownership-conversion service relies on.
      expect(manager.acquireSessionLifecycleLock(session.id)).toBe(false);

      const ptyCountBefore = ptyFactory.instances.length;
      const result = await manager.resumeSession(session.id);
      expect(result).toBeNull();
      // Rejected before any PTY was spawned.
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
      // The session was never put back in memory by the rejected resume.
      expect(manager.getSession(session.id)).toBeUndefined();
    },
  );

  it('releaseLifecycleLock lets a subsequent acquireSessionLifecycleLock (and ordinary resumeSession) succeed again', async () => {
    const manager = await getSessionManager();
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature-branch',
      agentId: 'claude-code',
    });
    await manager.pauseSession(session.id);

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
      await manager.pauseSession(session.id);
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
});
