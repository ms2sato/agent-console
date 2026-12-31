/**
 * Topic-split test for `WorkerManager`: the prompt-file and token-file writes of an agent activation
 * have a time limit. The writes and deletes that "never end" are real processes run by the real
 * `runAsUser`, with the limit asked for recorded and then shortened.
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
import { rootLogger } from '../../lib/logger.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { WorkerManager, type AgentActivationParams } from '../worker-manager.js';
import { runAsUser } from '../privilege-elevation.js';

const TEST_CONFIG_DIR = '/test/config';
const OTHER_USER = 'alice-not-the-server-user';
const SHORTENED_MS = 50;
const ptyFactory = createMockPtyFactory(44000);

type Target = 'prompt' | 'token';

describe('WorkerManager: time limit of the secret file writes', () => {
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

  function arrange(target: Target, { deleteHangs = false } = {}) {
    let hanging = true;
    const writeLimits: (number | undefined)[] = [];
    const deleteLimits: (number | undefined)[] = [];
    let tokenWritten: string | undefined;
    const runAsUserImpl: typeof runAsUser = async (opts) => {
      const isWrite = opts.command.includes('cat >');
      const isTarget = opts.command.includes(target === 'prompt' ? '.prompt' : '.token');
      if (isWrite && opts.command.includes('.token')) tokenWritten = String(opts.stdin);
      const hangs = hanging && (isWrite ? isTarget : deleteHangs);
      if (isWrite && isTarget) writeLimits.push(opts.timeoutMs);
      if (hanging && opts.command.startsWith('rm ')) deleteLimits.push(opts.timeoutMs);
      if (!hangs) return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      // Without a limit the process would never end; fail here instead of hanging the test.
      if (opts.timeoutMs === undefined) throw new Error('no time limit was given');
      return runAsUser({ username: null, command: 'exec sleep 600', timeoutMs: SHORTENED_MS });
    };

    const registry = new McpTokenRegistry();
    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      new WorkerOutputFileManager(),
      registry,
      async (username) => ({ uid: 1001, gid: 1001, homeDir: `/home/${username}` }),
      runAsUserImpl,
      undefined,
      undefined,
      undefined,
      async () => {},
    );
    const worker = manager.initializeAgentWorker({
      id: 'w1',
      name: 'agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
    });
    const params: AgentActivationParams = {
      session: buildInternalQuickSession(),
      sessionId: 'session-1',
      locationPath: '/test/path',
      agentId: CLAUDE_CODE_AGENT_ID,
      startupIntent: 'deliver-initial-prompt',
      initialPrompt: 'Do the task',
      repositoryEnvVars: {},
      username: OTHER_USER,
      createdByUserId: 'creator-id',
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: false,
    };
    params.session.workers.set(worker.id, worker);
    return {
      manager,
      worker,
      params,
      registry,
      writeLimits,
      deleteLimits,
      tokenWritten: () => tokenWritten,
      stopHanging: () => {
        hanging = false;
      },
    };
  }

  const messages: Record<Target, string> = {
    prompt: 'Failed to write prompt file for worker w1',
    token: 'Failed to write MCP token file for worker w1',
  };

  // Catches: a write given no `timeoutMs`, or another limit than 30 s; a timed-out write that still
  // spawns; a token that stays valid after it.
  it.each<Target>(['prompt', 'token'])(
    'fails the activation when the %s file write never ends, and a later attach starts the agent',
    async (target) => {
      const arranged = arrange(target);
      const { manager, worker, params, registry } = arranged;

      await expect(manager.activateAgentWorkerPty(worker, params)).rejects.toThrow(messages[target]);

      expect(arranged.writeLimits).toEqual([30_000]);
      expect(ptyFactory.instances).toHaveLength(0);
      expect(worker.pty).toBeNull();
      const token = arranged.tokenWritten();
      if (token !== undefined) expect(registry.verify(token)).toBeNull();

      arranged.stopHanging();
      expect((await manager.activateAgentWorkerPty(worker, params)).spawned).toBe(true);
      expect(ptyFactory.instances).toHaveLength(1);
    },
  );

  // Catches: a delete given no limit (the caller would wait forever), and a delete that timed out
  // without a log line, which leaves a file behind unannounced.
  it.each<[Target, string[]]>([
    ['prompt', ['Failed to delete prompt file']],
    ['token', ['Failed to delete prompt file', 'Failed to delete MCP token file']],
  ])(
    'returns the error and logs the file left behind when the %s write and the delete never end',
    async (target, expectedWarnings) => {
      const arranged = arrange(target, { deleteHangs: true });
      const { manager, worker, params, registry } = arranged;
      const warn = spyOn(rootLogger, 'warn');
      try {
        await expect(manager.activateAgentWorkerPty(worker, params)).rejects.toThrow(messages[target]);

        const logged = warn.mock.calls.map((call) => call[1]);
        for (const message of expectedWarnings) expect(logged).toContain(message);
        // Asserted here: the clean-up catches what the fake throws for a delete with no limit.
        // One file can be deleted by more than one clean-up path, so every call is checked.
        expect([...new Set(arranged.deleteLimits)]).toStrictEqual([30_000]);
      } finally {
        warn.mockRestore();
      }
      const token = arranged.tokenWritten();
      if (token !== undefined) expect(registry.verify(token)).toBeNull();

      arranged.stopHanging();
      expect((await manager.activateAgentWorkerPty(worker, params)).spawned).toBe(true);
    },
  );
});
