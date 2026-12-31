/**
 * Topic-split test for `WorkerManager`: what an activation that would continue a
 * conversation does with the answer to "does it exist on the agent's side".
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { rootLogger } from '../../lib/logger.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { buildInternalQuickSession } from '../../__tests__/utils/build-test-data.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { WorkerManager, type AgentActivationParams } from '../worker-manager.js';
import { FRESH_START_SDK_SESSION_ID, type StartupIntent } from '../startup-intent.js';
import type { ConversationExistence, ConversationExistenceQuestion } from '../agents/conversation-existence.js';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(40000);

describe('WorkerManager: continuing a conversation that may not exist', () => {
  let agentManager: AgentManager;
  let answer: ConversationExistence;

  const ask = mock(async (_question: ConversationExistenceQuestion) => answer);

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    ptyFactory.reset();
    ask.mockClear();
    answer = 'absent';
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function activate(
    sdkSessionId: string | null,
    startupIntent: StartupIntent = 'continue',
    session = buildInternalQuickSession(),
  ) {
    const manager = new WorkerManager(
      new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      agentManager,
      new WorkerOutputFileManager(),
      undefined, undefined, undefined, undefined, undefined, undefined,
      async () => {},
      undefined,
      ask,
    );
    const worker = manager.initializeAgentWorker({
      id: 'w1',
      name: 'agent',
      createdAt: new Date().toISOString(),
      agentId: CLAUDE_CODE_AGENT_ID,
      sdkSessionId,
    });
    const params: AgentActivationParams = {
      session,
      sessionId: 'session-1',
      locationPath: '/test/path',
      agentId: CLAUDE_CODE_AGENT_ID,
      startupIntent,
      repositoryEnvVars: {},
      username: 'testuser',
      resolver: new SessionDataPathResolver(`${TEST_CONFIG_DIR}/_quick`, TEST_CONFIG_DIR),
      revived: false,
    };
    const result = await manager.activateAgentWorkerPty(worker, params);
    const typed = () => ptyFactory.instances.at(-1)!.writtenData.join('');
    return { manager, worker, params, result, typed };
  }

  it('starts the agent under the same conversation id when the answer is absent', async () => {
    const { worker, result, typed } = await activate('conv-1');

    expect(typed()).toContain("--session-id 'conv-1'");
    expect(typed()).not.toContain('--resume');
    expect(worker.sdkSessionId).toBe('conv-1');
    expect(result).toEqual({ spawned: true, startedNewConversation: true, initialPromptAttached: false });
    expect(ask.mock.calls[0]![0]).toEqual({
      agentId: CLAUDE_CODE_AGENT_ID,
      sessionId: 'session-1',
      conversationId: 'conv-1',
      username: 'testuser',
      cwd: '/test/path',
      repositoryEnvVars: {},
    });
  });

  it('writes one info line and no warning for a worker that was never meant to get the session prompt', async () => {
    const warnSpy = spyOn(rootLogger, 'warn');
    const infoSpy = spyOn(rootLogger, 'info');
    try {
      await activate('conv-1', 'continue', buildInternalQuickSession([], { initialPrompt: 'Do the task' }));

      const events = (spy: typeof warnSpy) =>
        spy.mock.calls.map((call) => call[0] as { event?: string }).filter((fields) => fields.event?.startsWith('agent_started_'));
      expect(events(warnSpy)).toEqual([]);
      expect(events(infoSpy)).toEqual([
        { event: 'agent_started_new_conversation', sessionId: 'session-1', workerId: 'w1' } as { event?: string },
      ]);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it.each(['exists', 'unknown'] as const)('continues when the answer is %s', async (value) => {
    answer = value;

    const { result, typed } = await activate('conv-1');

    expect(typed()).toContain("--resume 'conv-1'");
    expect(result).toEqual({ spawned: true, startedNewConversation: false, initialPromptAttached: false });
  });

  it('asks nothing for a worker without a conversation id', async () => {
    const { result, typed } = await activate(null);

    expect(ask).not.toHaveBeenCalled();
    expect(typed()).toContain("claude '-c'");
    expect(result).toEqual({ spawned: true, startedNewConversation: false, initialPromptAttached: false });
  });

  it('asks nothing for the fresh-start mark, and reports a new conversation', async () => {
    const { worker, result } = await activate(FRESH_START_SDK_SESSION_ID);

    expect(ask).not.toHaveBeenCalled();
    expect(worker.sdkSessionId).not.toBe(FRESH_START_SDK_SESSION_ID);
    expect(result).toEqual({ spawned: true, startedNewConversation: true, initialPromptAttached: false });
  });

  it('asks nothing for a start that does not continue', async () => {
    await activate('conv-1', 'fresh');

    expect(ask).not.toHaveBeenCalled();
  });

  it('gives the exit listener no agent exit details for a terminal that ends during the server shutdown', async () => {
    const { manager } = await activate('conv-1', 'fresh');
    const onExit = mock(() => {});
    manager.setGlobalPtyExitCallback(onExit);
    manager.markServerShuttingDown();

    await ptyFactory.instances.at(-1)!.simulateExit(0);

    expect(onExit).toHaveBeenCalledWith('session-1', 'w1', 'unexpected', undefined);
  });

  it('asks nothing and starts nothing when the terminal is already there', async () => {
    const { manager, worker, params } = await activate('conv-1');
    ask.mockClear();

    const again = await manager.activateAgentWorkerPty(worker, params);

    expect(ask).not.toHaveBeenCalled();
    expect(again).toEqual({ spawned: false, startedNewConversation: false, initialPromptAttached: false });
    expect(ptyFactory.instances).toHaveLength(1);
  });
});
