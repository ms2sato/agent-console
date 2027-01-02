import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import type { SessionManager } from '../session-manager.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

/**
 * `isWorkerRemovedFromLiveSession` answers true only for a worker that is gone from a session that is
 * live in memory. A caller destroys things on true, so every state in which the worker only LOOKS
 * absent answers false. Real SessionManager, real SQLite.
 */

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(30000);
let importCounter = 0;
let agentManager: AgentManager;

class FailableSessionRepository extends SqliteSessionRepository {
  failSave = false;

  override async save(...args: Parameters<SqliteSessionRepository['save']>): Promise<void> {
    if (this.failSave) throw new Error('row save failed');
    return super.save(...args);
  }
}

/** Holds the next repository env lookup, which a restart and a resume await midway. */
function createGate() {
  let armed = false;
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const atGate = new Promise<void>((resolve) => { reached = resolve; });
  return {
    arm: () => { armed = true; },
    release: () => release(),
    atGate,
    pass: async () => {
      if (!armed) return;
      armed = false;
      reached();
      await held;
    },
  };
}

describe('SessionManager.isWorkerRemovedFromLiveSession', () => {
  let manager: SessionManager | undefined;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/path/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    manager?.dispose();
    manager = undefined;
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function setup() {
    const sessionRepository = new FailableSessionRepository(getDatabase());
    const gate = createGate();
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const created: SessionManager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository,
      db: getDatabase(),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        // The template variable makes a resume and a restart look the worktree index up, where the gate is.
        mapping: () => ({ name: 'test-repo', path: '/test/repo', envVars: 'NUM={{WORKTREE_NUM}}' }),
        getWorktreeIndexNumber: async () => {
          await gate.pass();
          return 5;
        },
      }),
      executeHookCommand: async () => ({ success: true }),
      readiness: { minOutputBytes: 100, settleMs: 20, capMs: 150 },
      jobQueue: new JobQueue(getDatabase()),
    });
    manager = created;
    const session = await created.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'branch-removed-worker',
      agentId: 'claude-code',
    });
    const agent = session.workers.find((w) => w.type === 'agent')!;
    const terminal = (await created.createWorker(session.id, { type: 'terminal' }))!;
    const removed = () => created.isWorkerRemovedFromLiveSession(session.id, agent.id);
    const terminalRemoved = () => created.isWorkerRemovedFromLiveSession(session.id, terminal.id);
    return { manager: created, sessionRepository, gate, session, agent, terminal, removed, terminalRemoved };
  }

  // Mutation caught: the answer being constant, or ignoring which worker was asked about.
  it('is false for a worker of a live session and true once it is deleted, for that worker only', async () => {
    const { manager, session, terminal, removed, terminalRemoved } = await setup();
    expect(terminalRemoved()).toBe(false);

    await manager.deleteWorker(session.id, terminal.id);

    expect(terminalRemoved()).toBe(true);
    expect(removed()).toBe(false);
  });

  // Mutation caught: dropping the "session is in memory" condition (a paused session, and the pause half
  // of a conversion, have no worker in memory), or a resume publishing the session with no workers.
  it('is false while the session is paused, under a conversion lock too, and after its resume', async () => {
    const { manager, session, removed } = await setup();
    expect(manager.acquireSessionLifecycleLock(session.id)).toBe(true);
    await manager.pauseSession(session.id, 'user');
    expect(manager.getSession(session.id)).toBeUndefined();
    expect(removed()).toBe(false);

    expect(await manager.resumeSessionAsConversionContinuation(session.id)).not.toBeNull();
    manager.releaseSessionLifecycleLock(session.id);

    expect(removed()).toBe(false);
  });

  // Mutation caught: the same condition, for a session this run never loaded (not yet restored at start).
  it('is false for a session that is not loaded', async () => {
    const { manager } = await setup();
    expect(manager.isWorkerRemovedFromLiveSession('not-loaded-yet', 'any-worker')).toBe(false);
  });

  // Mutation caught: a resume publishing the session before all its workers are in it.
  it('is false for every worker while a resume is midway', async () => {
    const { manager, gate, session, removed, terminalRemoved } = await setup();
    await manager.pauseSession(session.id, 'user');
    gate.arm();
    const resuming = manager.resumeSession(session.id);
    await gate.atGate;

    try {
      expect(manager.getSession(session.id)).toBeDefined();
      expect(removed()).toBe(false);
      expect(terminalRemoved()).toBe(false);
    } finally {
      gate.release();
      await resuming;
    }
  });

  // Mutation caught: dropping the isPausing condition. The worker is deleted first so that only that
  // condition can make the answer false.
  it('is false while a pause is in flight', async () => {
    const { manager, session, terminal, terminalRemoved } = await setup();
    await manager.deleteWorker(session.id, terminal.id);

    const pausing = manager.pauseSession(session.id, 'user');
    try {
      expect(manager.getSession(session.id)).toBeDefined();
      expect(terminalRemoved()).toBe(false);
    } finally {
      await pausing;
    }
  });

  // Mutation caught: dropping the isDeleting condition, same construction.
  it('is false while the session is being deleted', async () => {
    const { manager, session, terminal, terminalRemoved } = await setup();
    await manager.deleteWorker(session.id, terminal.id);

    const deleting = manager.deleteSession(session.id);
    try {
      expect(manager.getSession(session.id)).toBeDefined();
      expect(terminalRemoved()).toBe(false);
    } finally {
      await deleting;
    }
  });

  // Mutation caught: a restart taking the old worker out of the map before the new one is in.
  it('is false while a restart replaces the worker under the same id, and after it', async () => {
    const { manager, gate, session, agent, removed } = await setup();
    gate.arm();
    const restarting = manager.restartAgentWorker(session.id, agent.id, 'continue');
    await gate.atGate;

    try {
      expect(removed()).toBe(false);
    } finally {
      gate.release();
    }
    expect(await restarting).not.toBeNull();
    expect(removed()).toBe(false);
  });

  // Mutation caught: deleteWorker removing the worker from memory before its write committed.
  it('is false when the delete of the worker failed to save', async () => {
    const { manager, sessionRepository, session, terminal, terminalRemoved } = await setup();
    sessionRepository.failSave = true;

    await expect(manager.deleteWorker(session.id, terminal.id)).rejects.toThrow('row save failed');

    sessionRepository.failSave = false;
    expect(terminalRemoved()).toBe(false);
  });
});
