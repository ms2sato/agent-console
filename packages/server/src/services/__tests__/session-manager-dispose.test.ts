import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import { disposeAllLiveSessionManagers } from '../live-session-managers.js';
import type { SessionManager } from '../session-manager.js';

const TEST_CONFIG_DIR = '/test/config';
const CAP_MS = 100;
const OBSERVE_MS = CAP_MS * 2.5;

const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function createManager(): Promise<SessionManager> {
  const { SessionManager: Manager } = await import('../session-manager.js');
  return Manager.create({
    sessionRepository: new SqliteSessionRepository(getDatabase()),
    db: getDatabase(),
    userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
    pathExists: async () => true,
    agentManager,
    mcpTokenRegistry: new McpTokenRegistry(),
    repositoryLookup: defaultRepositoryLookup,
    repositoryEnvLookup: makeRepositoryEnvLookup({
      mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
      getWorktreeIndexNumber: async () => 5,
    }),
    executeHookCommand: async () => ({ success: true }),
    readiness: { minOutputBytes: 100, settleMs: 20, capMs: CAP_MS },
    jobQueue: new JobQueue(getDatabase()),
  });
}

let branchCounter = 0;
async function startReadinessWait(manager: SessionManager) {
  const session = await manager.createSession({
    type: 'worktree',
    locationPath: '/test/path',
    repositoryId: 'repo-1',
    worktreeId: `branch-dispose-${branchCounter++}`,
    agentId: 'claude-code',
  });
  const agent = session.workers.find((w) => w.type === 'agent')!;
  let settled = false;
  void manager.waitForWorkerReady(session.id, agent.id).then(() => {
    settled = true;
  });
  // Let the wait register its output listener (it does so once the command injection has resolved).
  await settle(10);
  const internal = manager.getWorker(session.id, agent.id);
  if (!internal || internal.type !== 'agent') throw new Error('not an agent worker');
  return { sessionId: session.id, internal, isSettled: () => settled };
}

function warnsFor(spy: ReturnType<typeof spyOn>, sessionId: string): string[] {
  return spy.mock.calls
    .filter((c: unknown[]) => (c[0] as { sessionId?: string } | undefined)?.sessionId === sessionId)
    .map((c: unknown[]) => String(c[1]));
}

describe('SessionManager.dispose / cancelReadinessWaits', () => {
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
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  it('control: an uncancelled readiness wait hits its cap and warns', async () => {
    const manager = await createManager();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const wait = await startReadinessWait(manager);
      expect(wait.internal.postInjectionOutputWaiters.size).toBe(1);

      await settle(OBSERVE_MS);

      expect(warnsFor(warnSpy, wait.sessionId)).toEqual(['Agent worker was not ready before a waiting notification or the deferred digest; proceeding']);
      expect(wait.isSettled()).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('cancelReadinessWaits clears both timers and the output listener, logs nothing, and leaves the promise pending', async () => {
    const manager = await createManager();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const wait = await startReadinessWait(manager);
      expect(wait.internal.postInjectionOutputWaiters.size).toBe(1);

      manager.cancelReadinessWaits();

      expect(wait.internal.postInjectionOutputWaiters.size).toBe(0);
      await settle(OBSERVE_MS);
      expect(warnsFor(warnSpy, wait.sessionId)).toEqual([]);
      expect(wait.isSettled()).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a readiness wait that finished on its own is not left behind for a later cancel', async () => {
    const manager = await createManager();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const wait = await startReadinessWait(manager);
      await settle(OBSERVE_MS);
      expect(wait.isSettled()).toBe(true);
      warnSpy.mockClear();

      expect(() => manager.cancelReadinessWaits()).not.toThrow();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('dispose stops the readiness wait and is idempotent', async () => {
    const manager = await createManager();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      const wait = await startReadinessWait(manager);

      manager.dispose();
      expect(() => manager.dispose()).not.toThrow();

      await settle(OBSERVE_MS);
      expect(warnsFor(warnSpy, wait.sessionId)).toEqual([]);
      expect(wait.isSettled()).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a readiness wait requested after dispose registers no timer or waiter, never warns and stays pending', async () => {
    const manager = await createManager();
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-dispose-${branchCounter++}`,
      agentId: 'claude-code',
    });
    const agent = session.workers.find((w) => w.type === 'agent')!;
    const internal = manager.getWorker(session.id, agent.id);
    if (!internal || internal.type !== 'agent') throw new Error('not an agent worker');
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      manager.dispose();

      let settled = false;
      void manager.waitForWorkerReady(session.id, agent.id).then(() => {
        settled = true;
      });
      await settle(OBSERVE_MS);

      expect(internal.postInjectionOutputWaiters.size).toBe(0);
      expect(warnsFor(warnSpy, session.id)).toEqual([]);
      expect(settled).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('dispose runs the three stops in order', async () => {
    const manager = await createManager();
    const order: string[] = [];
    const spies = [
      spyOn(manager, 'disposeConversionHolds').mockImplementation(() => void order.push('holds')),
      spyOn(manager, 'disposeNotificationOutbox').mockImplementation(() => void order.push('outbox')),
      spyOn(manager, 'cancelReadinessWaits').mockImplementation(() => void order.push('readiness')),
    ];

    manager.dispose();

    expect(order).toEqual(['holds', 'outbox', 'readiness']);
    spies.forEach((s) => s.mockRestore());
  });

  it('dispose removes the manager from the registry, a manager that was not disposed stays in it', async () => {
    const disposed = await createManager();
    const kept = await createManager();
    const disposedSpy = spyOn(disposed, 'dispose');
    const keptSpy = spyOn(kept, 'dispose');

    disposed.dispose();
    expect(disposedSpy).toHaveBeenCalledTimes(1);
    disposeAllLiveSessionManagers();

    expect(disposedSpy).toHaveBeenCalledTimes(1);
    expect(keptSpy).toHaveBeenCalledTimes(1);
  });

  it('dispose touches no database: it runs after the database is closed', async () => {
    const manager = await createManager();
    await startReadinessWait(manager);
    await closeDatabase();

    expect(() => manager.dispose()).not.toThrow();
  });
});
