/**
 * Topic-split test for `WorkerManager`: overlapping activations of one shell worker run one at a time.
 * Every case holds the first activation at a wait and releases it only after the second call was made,
 * so no case depends on timing.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { buildInternalQuickSession } from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { AgentManager } from '../agent-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { ActivationSupersededError, WorkerManager, type TerminalActivationParams } from '../worker-manager.js';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(43000);

type Wait = 'output offset load' | 'output epoch load' | 'spawn cwd check';

describe('WorkerManager: overlapping activations of one shell worker', () => {
  let agentManager: AgentManager;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    ptyFactory.reset();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  /** A shell worker whose first arrival at `wait` is held until `gate` settles. */
  function arrange(wait: Wait) {
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const calls: Record<Wait, number> = { 'output offset load': 0, 'output epoch load': 0, 'spawn cwd check': 0 };
    const hold = async (point: Wait) => {
      calls[point] += 1;
      if (point !== wait || calls[point] !== 1) return;
      reached.resolve();
      await gate.promise;
    };

    const outputFiles = new WorkerOutputFileManager();
    const getCurrentOffset = outputFiles.getCurrentOffset.bind(outputFiles);
    spyOn(outputFiles, 'getCurrentOffset').mockImplementation(async (...args) => {
      await hold('output offset load');
      return getCurrentOffset(...args);
    });
    const getEpoch = outputFiles.getEpoch.bind(outputFiles);
    spyOn(outputFiles, 'getEpoch').mockImplementation(async (...args) => {
      await hold('output epoch load');
      return getEpoch(...args);
    });

    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      outputFiles,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        await hold('spawn cwd check');
      },
    );
    const worker = manager.initializeTerminalWorker({ id: 'w1', name: 'shell', createdAt: new Date().toISOString() });
    const params: TerminalActivationParams = {
      session: buildInternalQuickSession(),
      sessionId: 'session-1',
      locationPath: '/test/path',
      repositoryEnvVars: {},
      username: 'testuser',
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: true,
    };
    params.session.workers.set(worker.id, worker);
    return { manager, worker, params, calls, reached: reached.promise, gate };
  }

  // Catches: no ordering between the two calls (two shells), and a second `worker.pty` check right
  // before the spawn in place of the ordering (the late call loads the offset and epoch again and
  // would write them under the live shell).
  it.each<Wait>(['output offset load', 'output epoch load', 'spawn cwd check'])(
    'starts one shell when the first is held at the %s',
    async (wait) => {
      const { manager, worker, params, calls, reached, gate } = arrange(wait);

      const first = manager.activateTerminalWorkerPty(worker, params);
      await reached;
      const second = manager.activateTerminalWorkerPty(worker, params);
      gate.resolve();

      expect(await Promise.all([first, second])).toEqual([{ spawned: true }, { spawned: false }]);
      expect(ptyFactory.instances).toHaveLength(1);
      expect(calls).toEqual({ 'output offset load': 1, 'output epoch load': 1, 'spawn cwd check': 1 });
      expect(manager.hasPtyActivationInProgress(worker)).toBe(false);
    },
  );

  // Catches: a waiter that returns or rethrows the first one's failure instead of making its own
  // attempt, and a waiter that starts while the first is still running.
  it('lets the waiting call make its own attempt when the first one fails', async () => {
    const { manager, worker, params, calls, reached, gate } = arrange('spawn cwd check');

    const first = manager.activateTerminalWorkerPty(worker, params).then(
      () => 'no error',
      (error: Error) => error.message,
    );
    await reached;
    const second = manager.activateTerminalWorkerPty(worker, { ...params, revived: false });
    expect(calls['spawn cwd check']).toBe(1);
    gate.reject(new Error('first failed'));

    expect(await first).toBe('first failed');
    expect(await second).toEqual({ spawned: true });
    expect(ptyFactory.instances).toHaveLength(1);
  });

  // Catches: a waiter that does not re-check that its worker object is still the session's.
  it('starts nothing for a caller whose worker object was replaced while it waited', async () => {
    const { manager, worker, params, reached, gate } = arrange('spawn cwd check');

    // Replaced once the first one has spawned: before that, the first one would give way itself.
    manager.setOnPtyAttached(() => {
      params.session.workers.set(
        worker.id,
        manager.initializeTerminalWorker({ id: worker.id, name: 'shell', createdAt: worker.createdAt }),
      );
    });

    const first = manager.activateTerminalWorkerPty(worker, params);
    await reached;
    const second = manager.activateTerminalWorkerPty(worker, params).then(
      () => null,
      (error: unknown) => error,
    );
    gate.resolve();
    await first;

    expect(await second).toBeInstanceOf(ActivationSupersededError);
    expect(ptyFactory.instances).toHaveLength(1);
  });

  // Catches: an ordering entry that outlives the activation and keeps the worker from starting again.
  it('starts a new shell after the previous one ended', async () => {
    const { manager, worker, params, gate } = arrange('spawn cwd check');
    gate.resolve();

    expect(await manager.activateTerminalWorkerPty(worker, params)).toEqual({ spawned: true });
    await ptyFactory.instances[0]!.simulateExit(0);
    expect(await manager.activateTerminalWorkerPty(worker, params)).toEqual({ spawned: true });
    expect(ptyFactory.instances).toHaveLength(2);
  });
});
