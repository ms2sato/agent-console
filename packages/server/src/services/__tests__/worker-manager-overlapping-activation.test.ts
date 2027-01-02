/**
 * Topic-split test for `WorkerManager`: overlapping activations of one agent worker run one at a time.
 * Wherever the first one is when the second starts, there is one terminal, and the second writes and
 * revokes nothing.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { buildInternalQuickSession } from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { ActivationSupersededError, WorkerManager, type AgentActivationParams } from '../worker-manager.js';
import type { runAsUser } from '../privilege-elevation.js';

const TEST_CONFIG_DIR = '/test/config';
const OTHER_USER = 'alice-not-the-server-user';
const ptyFactory = createMockPtyFactory(41000);

type Wait =
  | 'exit work'
  | 'conversation question'
  | 'output offset load'
  | 'output epoch load'
  | 'OS user lookup for the prompt file'
  | 'prompt file write'
  | 'OS user lookup for the MCP token file'
  | 'MCP token file write'
  | 'spawn cwd check';

function createGate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  return {
    release,
    opened,
    arrive: async () => {
      arrivals += 1;
      await opened;
    },
    get arrivals() {
      return arrivals;
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(condition()).toBe(true);
}

interface ArrangeOptions {
  holdAll?: boolean;
  isRestartInFlight?: () => boolean;
  /** Holds the first removal of a file. */
  holdRemoval?: ReturnType<typeof createGate>;
}

describe('WorkerManager: overlapping activations of one agent worker', () => {
  const originalAuthMode = process.env.AUTH_MODE;
  let agentManager: AgentManager;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    process.env.AUTH_MODE = 'multi-user';
    await initializeDatabase(':memory:');
    resetProcessMock();
    ptyFactory.reset();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  /**
   * One worker whose activation passes every wait, with `wait` held for the
   * first activation that reaches it. `holdAll` holds every activation there.
   */
  function arrange(
    wait: Wait,
    { holdAll = false, isRestartInFlight = (): boolean => false, holdRemoval }: ArrangeOptions = {},
  ) {
    const gate = createGate();
    let calls = 0;
    const hold = async (point: Wait) => {
      if (point !== wait) return;
      calls += 1;
      if (holdAll || calls === 1) await gate.arrive();
    };

    let lookups = 0;
    const lookupOsUser = async (username: string) => {
      lookups += 1;
      // The first activation looks up twice: for the prompt file, then for the token file.
      if (wait === 'OS user lookup for the prompt file' && lookups === 1) await gate.arrive();
      if (wait === 'OS user lookup for the MCP token file' && lookups === 2) await gate.arrive();
      return { uid: 1001, gid: 1001, homeDir: `/home/${username}` };
    };

    const writes = { prompt: 0, token: 0 };
    let tokenInFile: string | undefined;
    let deletes = 0;
    /** Token writes and finished removals, in the order they happened. */
    const fileEvents: ('token written' | 'file removed')[] = [];
    const runAsUserImpl: typeof runAsUser = async (opts) => {
      if (opts.command.startsWith('rm -rf')) {
        deletes += 1;
        // The token file's removal, the second one: the start that follows must wait for the last removal.
        if (deletes === 2) await holdRemoval?.arrive();
        fileEvents.push('file removed');
      }
      if (opts.command.includes('cat >')) {
        if (opts.command.includes('.prompt')) {
          writes.prompt += 1;
          await hold('prompt file write');
        } else {
          writes.token += 1;
          fileEvents.push('token written');
          tokenInFile = String(opts.stdin);
          await hold('MCP token file write');
        }
      }
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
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

    const registry = new McpTokenRegistry();
    const mint = spyOn(registry, 'mint');
    const revoke = spyOn(registry, 'revoke');
    const revokeByWorker = spyOn(registry, 'revokeByWorker');

    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      outputFiles,
      registry,
      lookupOsUser,
      runAsUserImpl,
      undefined,
      undefined,
      undefined,
      async () => {
        await hold('spawn cwd check');
      },
      undefined,
      async () => {
        await hold('conversation question');
        return 'exists';
      },
      isRestartInFlight,
    );

    const continues = wait === 'conversation question';
    const worker = manager.initializeAgentWorker({
      id: 'w1',
      name: 'agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
      ...(continues ? { sdkSessionId: 'conv-1' } : {}),
    });
    const params: AgentActivationParams = {
      session: buildInternalQuickSession(),
      sessionId: 'session-1',
      locationPath: '/test/path',
      agentId: CLAUDE_CODE_AGENT_ID,
      ...(continues
        ? { startupIntent: 'continue' }
        : { startupIntent: 'deliver-initial-prompt', initialPrompt: 'Do the task' }),
      repositoryEnvVars: {},
      username: OTHER_USER,
      createdByUserId: 'creator-id',
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: true,
    };
    params.session.workers.set(worker.id, worker);

    /** One activation's worth of files and token, all still in place. */
    const expectOneActivationsFiles = () => {
      expect(writes).toEqual({ prompt: continues ? 0 : 1, token: 1 });
      expect(mint).toHaveBeenCalledTimes(1);
      expect(revoke).not.toHaveBeenCalled();
      expect(revokeByWorker).not.toHaveBeenCalled();
      expect(registry.verify(tokenInFile!)?.workerId).toBe('w1');
    };

    return {
      manager,
      fileEvents,
      worker,
      params,
      gate,
      registry,
      expectOneActivationsFiles,
      writes,
      mint,
      revoke,
      revokeByWorker,
      deletes: () => deletes,
    };
  }

  /**
   * Starts the second activation while the first is parked and lets it run as
   * far as it can before releasing. Bounded, so that a second activation which
   * waits for the first does not stall the test.
   */
  async function overlap({ manager, worker, params, gate }: ReturnType<typeof arrange>) {
    const first = manager.activateAgentWorkerPty(worker, params);
    await until(() => gate.arrivals >= 1);
    const second = manager.activateAgentWorkerPty(worker, params);
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 100))]);
    gate.release();
    return Promise.all([first, second]);
  }

  const oneSpawned = (results: { spawned: boolean }[]) => results.map((result) => result.spawned).sort();

  it.each<Wait>([
    'conversation question',
    'output offset load',
    'output epoch load',
    'OS user lookup for the prompt file',
    'prompt file write',
    'OS user lookup for the MCP token file',
    'MCP token file write',
    'spawn cwd check',
  ])('starts one terminal when the first is held at the %s', async (wait) => {
    const arranged = arrange(wait);

    const results = await overlap(arranged);

    expect(arranged.gate.arrivals).toBe(1);
    expect(ptyFactory.instances).toHaveLength(1);
    expect(oneSpawned(results)).toEqual([false, true]);
    arranged.expectOneActivationsFiles();
  });

  it('starts one terminal when both wait for the exit work of the worker', async () => {
    const arranged = arrange('exit work');
    const { manager, worker, params, gate } = arranged;
    manager.addExitWork(worker.id, gate.opened);

    const first = manager.activateAgentWorkerPty(worker, params);
    const second = manager.activateAgentWorkerPty(worker, params);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ptyFactory.instances).toHaveLength(0);
    gate.release();
    const results = await Promise.all([first, second]);

    expect(ptyFactory.instances).toHaveLength(1);
    expect(oneSpawned(results)).toEqual([false, true]);
    arranged.expectOneActivationsFiles();
  });

  it('starts one terminal when both would ask the conversation question', async () => {
    const arranged = arrange('conversation question', { holdAll: true });

    const results = await overlap(arranged);

    expect(ptyFactory.instances).toHaveLength(1);
    expect(oneSpawned(results)).toEqual([false, true]);
    arranged.expectOneActivationsFiles();
  });

  const WAITS: Wait[] = [
    'exit work',
    'conversation question',
    'output offset load',
    'output epoch load',
    'OS user lookup for the prompt file',
    'prompt file write',
    'OS user lookup for the MCP token file',
    'MCP token file write',
    'spawn cwd check',
  ];

  // Catches: an activation that does not ask, before each file write and before the spawn, whether its worker
  // object is still the session's (`replaced`) and no restart of it is in progress (`restarting`).
  it.each(WAITS.flatMap((wait) => [[wait, 'replaced'], [wait, 'restarting']] as const))(
    'gives way when held at the %s and then %s: no terminal, no further file, only its own token revoked',
    async (wait, change) => {
      let restarting = false;
      const arranged = arrange(wait, { isRestartInFlight: () => restarting });
      const { manager, worker, params, gate } = arranged;
      if (wait === 'exit work') manager.addExitWork(worker.id, gate.opened);

      const activation = manager.activateAgentWorkerPty(worker, params).then(
        () => null,
        (error: unknown) => error,
      );
      if (wait !== 'exit work') await until(() => gate.arrivals >= 1);
      const writtenBefore = { ...arranged.writes };
      if (change === 'restarting') restarting = true;
      else params.session.workers.set(worker.id, manager.initializeAgentWorker({
        id: worker.id,
        name: 'agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      }));
      gate.release();

      expect(await activation).toBeInstanceOf(ActivationSupersededError);
      expect(ptyFactory.instances).toHaveLength(0);
      expect(arranged.writes).toEqual(writtenBefore);
      expect(arranged.deletes()).toBe(0);
      expect(arranged.revokeByWorker).not.toHaveBeenCalled();
      expect(arranged.revoke).toHaveBeenCalledTimes(arranged.mint.mock.calls.length);
    },
  );

  // Catches: a start refused for a deleted worker that keeps the files it wrote (they may have landed after the
  // deletion's own cleanup), or, with a restart in flight too, that treats it as a restart and deletes nothing.
  it.each(
    (['prompt file write', 'MCP token file write', 'spawn cwd check'] as const).flatMap(
      (wait) => [[wait, false], [wait, true]] as const,
    ),
  )('deletes what it wrote when held at the %s and the worker is deleted (restart in flight: %s)', async (wait, restart) => {
    let restarting = false;
    const arranged = arrange(wait, { isRestartInFlight: () => restarting });
    const { manager, worker, params, gate } = arranged;

    const activation = manager.activateAgentWorkerPty(worker, params).then(
      () => null,
      (error: unknown) => error,
    );
    await until(() => gate.arrivals >= 1);
    manager.markWorkerDeleted(params.session, worker.id);
    restarting = restart;
    gate.release();

    expect(await activation).toBeInstanceOf(ActivationSupersededError);
    expect(ptyFactory.instances).toHaveLength(0);
    expect(arranged.deletes()).toBeGreaterThanOrEqual(arranged.writes.prompt + arranged.writes.token);
    expect(arranged.writes.prompt).toBe(1);
    expect(arranged.writes.token).toBe(wait === 'prompt file write' ? 0 : 1);
    expect(arranged.revoke).toHaveBeenCalledTimes(arranged.mint.mock.calls.length);
  });

  // Catches: the removal of a refused start's files not being exit work of the id, so the start that follows a
  // failed deletion writes its files while the removal can still take them.
  it('makes the next start of the id wait for the removal of a refused start', async () => {
    const removal = createGate();
    const arranged = arrange('MCP token file write', { holdRemoval: removal });
    const { manager, worker, params, gate } = arranged;

    const refused = manager.activateAgentWorkerPty(worker, params).then(
      () => null,
      (error: unknown) => error,
    );
    await until(() => gate.arrivals >= 1);
    manager.markWorkerDeleted(params.session, worker.id);
    gate.release();
    await until(() => removal.arrivals >= 1);
    manager.unmarkWorkerDeleted(params.session, worker.id);
    const successor = manager.initializeAgentWorker({
      id: worker.id,
      name: 'agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
    });
    params.session.workers.set(worker.id, successor);
    const exitWork = manager.pendingExitWork(worker.id);
    expect(exitWork).toBeDefined();
    const next = manager.activateAgentWorkerPty(successor, params);
    // A turn of the event loop, so that a start that does not wait would have written by now.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(arranged.writes.token).toBe(1);
    removal.release();

    expect(await refused).toBeInstanceOf(ActivationSupersededError);
    expect((await next).spawned).toBe(true);
    // The refused start's prompt and token are both gone before the next start writes its token.
    expect(arranged.fileEvents).toEqual(['token written', 'file removed', 'file removed', 'token written']);
  });

  // Catches: a shell activation that does not ask before its spawn.
  it.each(['replaced', 'restarting'] as const)('starts no shell for a terminal worker object %s during its start', async (change) => {
    let restarting = false;
    const arranged = arrange('spawn cwd check', { isRestartInFlight: () => restarting });
    const { manager, params, gate } = arranged;
    const shell = () => manager.initializeTerminalWorker({ id: 't1', name: 'shell', createdAt: new Date().toISOString() });
    const worker = shell();
    params.session.workers.set(worker.id, worker);

    const activation = manager.activateTerminalWorkerPty(worker, params).then(
      () => null,
      (error: unknown) => error,
    );
    await until(() => gate.arrivals >= 1);
    if (change === 'restarting') restarting = true;
    else params.session.workers.set(worker.id, shell());
    gate.release();

    expect(await activation).toBeInstanceOf(ActivationSupersededError);
    expect(ptyFactory.instances).toHaveLength(0);
  });

  /** A manager whose every activation parks at the cwd check until the test lets it through. */
  function arrangeQueue() {
    const parked: ReturnType<typeof Promise.withResolvers<void>>[] = [];
    let refusal: Error | null = null;
    let written = 0;
    let tokenInFile: string | undefined;
    let promptWrites = 0;
    let restarting = false;
    const registry = new McpTokenRegistry();
    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      new WorkerOutputFileManager(),
      registry,
      async (username) => ({ uid: 1001, gid: 1001, homeDir: `/home/${username}` }),
      async (opts) => {
        written += 1;
        if (opts.command.includes('cat >')) {
          if (opts.command.includes('.prompt')) promptWrites += 1;
          else tokenInFile = String(opts.stdin);
        }
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      },
      undefined,
      undefined,
      undefined,
      async () => {
        const next = Promise.withResolvers<void>();
        parked.push(next);
        await next.promise;
      },
      () => refusal,
      undefined,
      () => restarting,
    );
    const session = buildInternalQuickSession();
    /** A new worker object of the one id, in the session in place of the one before, as a restart leaves it. */
    const newWorker = () => {
      const worker = manager.initializeAgentWorker({
        id: 'w1',
        name: 'agent',
        createdAt: new Date().toISOString(),
        agentId: CLAUDE_CODE_AGENT_ID,
      });
      session.workers.set(worker.id, worker);
      return worker;
    };
    const params: AgentActivationParams = {
      session,
      sessionId: 'session-1',
      locationPath: '/test/path',
      agentId: CLAUDE_CODE_AGENT_ID,
      startupIntent: 'fresh',
      repositoryEnvVars: {},
      username: OTHER_USER,
      createdByUserId: 'creator-id',
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: false,
    };
    return {
      manager,
      newWorker,
      params,
      parked,
      restartInFlight: () => {
        restarting = true;
      },
      refuse: (error: Error) => {
        refusal = error;
      },
      writes: () => written,
      promptWrites: () => promptWrites,
      tokenInFile: () => tokenInFile,
      registry,
    };
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  const outcome = (activation: Promise<{ spawned: boolean }>) =>
    activation.then(
      (result) => (result.spawned ? 'spawned' : 'skipped'),
      (error: Error) => error.message,
    );

  it('runs three callers one at a time, and gives each the result of its own run', async () => {
    const { manager, newWorker, params, parked } = arrangeQueue();
    const worker = newWorker();

    const results = [1, 2, 3].map(() => outcome(manager.activateAgentWorkerPty(worker, params)));
    for (const [index, message] of ['first failed', 'second failed'].entries()) {
      await pause();
      expect(parked).toHaveLength(index + 1);
      parked[index]!.reject(new Error(message));
    }
    await pause();
    expect(parked).toHaveLength(3);
    parked[2]!.resolve();

    expect(await Promise.all(results)).toEqual(['first failed', 'second failed', 'spawned']);
    expect(ptyFactory.instances).toHaveLength(1);
  });

  it.each([new SessionPausingError('session-1'), new SessionDeletingError('session-1')])(
    'starts and writes nothing for a caller that waited while the session ended: %s',
    async (refusal) => {
      const { manager, newWorker, params, parked, refuse, writes } = arrangeQueue();
      const worker = newWorker();

      const first = outcome(manager.activateAgentWorkerPty(worker, params));
      const second = outcome(manager.activateAgentWorkerPty(worker, params));
      await pause();
      const writesOfFirst = writes();
      refuse(refusal);
      parked[0]!.resolve();
      await pause();
      parked[1]?.resolve();

      expect(await Promise.all([first, second])).toEqual([refusal.message, refusal.message]);
      expect(ptyFactory.instances).toHaveLength(0);
      // The one write more is the delete of the first one's token file.
      expect(writes()).toBe(writesOfFirst + 1);
    },
  );

  it('writes nothing for a caller that was overtaken while it waited', async () => {
    const { manager, newWorker, params, parked, writes, restartInFlight } = arrangeQueue();
    const worker = newWorker();

    const first = manager.activateAgentWorkerPty(worker, params);
    const second = manager.activateAgentWorkerPty(worker, { ...params, revived: true });
    const rejected = second.then(
      () => null,
      (error: unknown) => error,
    );
    await pause();
    const writesOfFirst = writes();
    restartInFlight();
    parked[0]!.reject(new Error('first failed'));
    await expect(first).rejects.toThrow('first failed');
    await pause();
    parked[1]?.resolve();

    expect(await rejected).toBeInstanceOf(ActivationSupersededError);
    // The one write more is the delete of the first one's token file.
    expect(writes()).toBe(writesOfFirst + 1);
  });

  it('spawns and writes nothing for a caller whose worker object was replaced while it waited', async () => {
    const { manager, newWorker, params, parked, writes, promptWrites, tokenInFile, registry } = arrangeQueue();
    const old = newWorker();
    const delivering: AgentActivationParams = { ...params, startupIntent: 'deliver-initial-prompt', initialPrompt: 'Do the task' };
    const attaching: AgentActivationParams = { ...delivering, revived: true };

    const first = outcome(manager.activateAgentWorkerPty(old, attaching));
    const waiter = manager.activateAgentWorkerPty(old, attaching).then(
      () => null,
      (error: unknown) => error,
    );
    await pause();
    const replacement = newWorker();
    const replacing = manager.activateAgentWorkerPty(replacement, delivering);
    await pause();
    parked[1]!.resolve();
    await replacing;
    const writesBefore = writes();
    const token = tokenInFile()!;
    parked[0]!.resolve();
    await first;
    await pause();
    parked[2]?.resolve();

    expect(await waiter).toBeInstanceOf(ActivationSupersededError);
    expect(ptyFactory.instances).toHaveLength(1);
    expect(writes()).toBe(writesBefore);
    expect(promptWrites()).toBe(2);
    expect(tokenInFile()).toBe(token);
    expect(registry.verify(token)?.workerId).toBe('w1');
  });

  it('writes nothing for a caller that waited into a restart whose new worker has not joined yet', async () => {
    const { manager, newWorker, params, parked, writes, restartInFlight } = arrangeQueue();
    const old = newWorker();

    const first = outcome(manager.activateAgentWorkerPty(old, params));
    const waiter = manager.activateAgentWorkerPty(old, { ...params, revived: true }).then(
      () => null,
      (error: unknown) => error,
    );
    await pause();
    const writesOfFirst = writes();
    restartInFlight();
    parked[0]!.reject(new Error('first failed'));
    await first;
    await pause();
    parked[1]?.resolve();

    expect(await waiter).toBeInstanceOf(ActivationSupersededError);
    expect(ptyFactory.instances).toHaveLength(0);
    // The one write more is the delete of the first one's token file.
    expect(writes()).toBe(writesOfFirst + 1);
  });

  it('types the initial prompt once when the first one failed before its spawn', async () => {
    const { manager, newWorker, params, parked } = arrangeQueue();
    const worker = newWorker();
    const delivering: AgentActivationParams = { ...params, startupIntent: 'deliver-initial-prompt', initialPrompt: 'Do the task' };

    const first = outcome(manager.activateAgentWorkerPty(worker, delivering));
    const second = outcome(manager.activateAgentWorkerPty(worker, delivering));
    await pause();
    parked[0]!.reject(new Error('first failed'));
    await pause();
    parked[1]!.resolve();

    expect(await Promise.all([first, second])).toEqual(['first failed', 'spawned']);
    const typed = ptyFactory.instances.map((pty) => pty.writtenData.join(''));
    expect(typed).toHaveLength(1);
    expect(typed[0]!.match(/w1\.prompt/g)).toHaveLength(1);
  });

  it('reads at its turn whether the initial prompt was delivered, not when it was called', async () => {
    const hold = createGate();
    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      new WorkerOutputFileManager(),
      undefined,
      async (username) => ({ uid: 1001, gid: 1001, homeDir: `/home/${username}` }),
      async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false }),
      undefined,
      undefined,
      undefined,
      async () => {
        await hold.arrive();
      },
      undefined,
      async () => 'absent',
    );
    const worker = manager.initializeAgentWorker({
      id: 'w1',
      name: 'agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
      deliverInitialPromptOnActivation: true,
    });
    const session = buildInternalQuickSession([worker], { initialPrompt: 'Do the task' });
    // The first one's agent gets the prompt and ends before the waiting caller has its turn.
    manager.setOnPtyAttached(() => {
      if (ptyFactory.instances.length !== 1) return;
      session.initialPromptDelivered = true;
      void ptyFactory.instances[0]!.simulateExit(0);
    });
    const params: AgentActivationParams = {
      session,
      sessionId: 'session-1',
      locationPath: '/test/path',
      agentId: CLAUDE_CODE_AGENT_ID,
      startupIntent: 'deliver-initial-prompt',
      initialPrompt: 'Do the task',
      repositoryEnvVars: {},
      username: OTHER_USER,
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: false,
    };

    const first = manager.activateAgentWorkerPty(worker, params);
    const second = manager.activateAgentWorkerPty(worker, {
      ...params,
      startupIntent: 'continue',
      initialPrompt: undefined,
    });
    hold.release();
    await Promise.all([first, second]);

    const typed = ptyFactory.instances.map((pty) => pty.writtenData.join(''));
    expect(typed).toHaveLength(2);
    expect(typed[0]).toContain('w1.prompt');
    expect(typed[1]).toContain('--session-id');
    expect(typed[1]).not.toContain('w1.prompt');
  });

  it('keeps no entry after an activation settles, however it ends', async () => {
    const { manager, newWorker, params, parked, refuse } = arrangeQueue();
    const settle = async (end: (index: number) => void) => {
      const worker = newWorker();
      const index = parked.length;
      const activation = outcome(manager.activateAgentWorkerPty(worker, params));
      await pause();
      expect(manager.hasPtyActivationInProgress(worker)).toBe(true);
      end(index);
      await activation;
      await pause();
      expect(manager.hasPtyActivationInProgress(worker)).toBe(false);
    };

    await settle((index) => parked[index]!.resolve());
    await settle((index) => parked[index]!.reject(new Error('threw')));
    await settle((index) => {
      refuse(new SessionPausingError('session-1'));
      parked[index]!.resolve();
    });
  });

  it('does not make a new worker object of the same id wait for one that hangs', async () => {
    const { manager, newWorker, params, parked } = arrangeQueue();

    const hanging = outcome(manager.activateAgentWorkerPty(newWorker(), params));
    try {
      await pause();
      const replacement = newWorker();
      const activation = manager.activateAgentWorkerPty(replacement, params);
      await pause();
      expect(parked).toHaveLength(2);
      parked[1]!.resolve();

      expect((await activation).spawned).toBe(true);
      expect(replacement.pty).not.toBeNull();
    } finally {
      parked[0]!.reject(new Error('released'));
      await hanging;
    }
  });
});
