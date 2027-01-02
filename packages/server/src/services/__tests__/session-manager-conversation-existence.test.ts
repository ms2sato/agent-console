/**
 * Topic-split test for `SessionManager`: an agent that ended before its
 * conversation began, and whether its initial prompt is delivered again. Uses
 * the SQLite session repository, because the stored flags are under test.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { rootLogger } from '../../lib/logger.js';
import type { ConversationExistence } from '../agents/conversation-existence.js';
import { AgentExitRelay, type UnexpectedAgentExit } from '../bootstrap/agent-exit-relay.js';
import { ManagedSessionKeeper } from '../bootstrap/managed-session-keeper.js';

const TEST_CONFIG_DIR = '/test/config';
const WARN_EVENT = 'agent_started_fresh_without_prompt';
const ptyFactory = createMockPtyFactory(50000);
let importCounter = 0;

describe('SessionManager: an agent that ended before its conversation began', () => {
  let agentManager: AgentManager;
  let sessionRepository: SqliteSessionRepository;
  let jobQueue: JobQueue;
  /** What the next question is answered with; a promise holds the answer back. */
  let answer: ConversationExistence | Promise<ConversationExistence>;
  let asked: number;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    answer = 'absent';
    asked = 0;
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    sessionRepository = new SqliteSessionRepository(getDatabase());
    jobQueue = new JobQueue(getDatabase());
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function setup(onUnexpectedAgentExit?: (event: UnexpectedAgentExit) => void) {
    const module = (await import(`../session-manager.js?v=conversation-existence-${++importCounter}`)) as typeof import('../session-manager.js');
    const manager = await module.SessionManager.create({
      sessionRepository,
      db: getDatabase(),
      jobQueue,
      onUnexpectedAgentExit,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      assertSpawnCwdFn: async () => {},
      // The prompt file's write and delete, without a real process.
      runAsUserImpl: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false }),
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      sweepOrphanProcessesImpl: async () => ({
        killedCount: 0,
        raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
      }),
      askConversationExistence: async () => {
        asked++;
        return answer;
      },
    });

    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: CLAUDE_CODE_AGENT_ID,
      initialPrompt: 'Do the task',
    });
    const workerId = session.workers.find((w) => w.type === 'agent')!.id;
    await settled(manager, session.id);
    return { manager, sessionId: session.id, workerId, first: lastPty() };
  }

  type Manager = Awaited<ReturnType<typeof setup>>['manager'];

  const lastPty = () => ptyFactory.instances.at(-1)!;
  const typedInto = (pty: MockPty) => pty.writtenData.join('');
  /** The prompt is typed as a substitution of its file. */
  const carriesPrompt = (pty: MockPty) => typedInto(pty).includes('.prompt');
  const conversationIdOf = (pty: MockPty) => /--(?:session-id|resume) '([^']+)'/.exec(typedInto(pty))![1]!;

  async function settled(manager: Manager, sessionId: string) {
    while (manager.hasSessionSaveEntry(sessionId)) await Bun.sleep(1);
  }

  /** The agent ends by itself, and everything the exit starts is over. */
  async function agentEnds(manager: Manager, sessionId: string, workerId: string, exitCode = 0, signal?: string) {
    await lastPty().simulateExit(exitCode, signal);
    await manager['workerManager'].pendingExitWork(workerId);
    await settled(manager, sessionId);
  }

  async function open(manager: Manager, sessionId: string, workerId: string) {
    expect(await manager.restoreWorker(sessionId, workerId)).toMatchObject({ success: true });
    await settled(manager, sessionId);
    return lastPty();
  }

  const delivered = async (sessionId: string) =>
    (await getDatabase().selectFrom('sessions').select('initial_prompt_delivered').where('id', '=', sessionId).executeTakeFirstOrThrow())
      .initial_prompt_delivered;

  const pendingMark = async (workerId: string) =>
    (await getDatabase().selectFrom('workers').select('deliver_initial_prompt_on_activation').where('id', '=', workerId).executeTakeFirstOrThrow())
      .deliver_initial_prompt_on_activation;

  it('(1) prompt typed, agent ends, absent: the next start delivers it once, and a start after a conversation exists does not', async () => {
    const { manager, sessionId, workerId, first } = await setup();
    expect(carriesPrompt(first)).toBe(true);
    expect(await delivered(sessionId)).toBe(1);

    await agentEnds(manager, sessionId, workerId);
    expect(await delivered(sessionId)).toBe(0);

    const second = await open(manager, sessionId, workerId);
    expect(typedInto(second)).toContain(`--session-id '${conversationIdOf(first)}'`);
    expect(carriesPrompt(second)).toBe(true);
    expect(manager.getWorkerOutputBuffer(sessionId, workerId)).toContain('new process, new conversation');
    expect(await delivered(sessionId)).toBe(1);

    answer = 'exists';
    await agentEnds(manager, sessionId, workerId);
    const third = await open(manager, sessionId, workerId);
    expect(typedInto(third)).toContain('--resume');
    expect(carriesPrompt(third)).toBe(false);
  });

  it('(2) prompt received, restart with a new conversation that ends before any message: start template, no prompt', async () => {
    const { manager, sessionId, workerId, first } = await setup();
    await manager.restartAgentWorker(sessionId, workerId, 'fresh');
    await settled(manager, sessionId);
    const restarted = lastPty();
    expect(conversationIdOf(restarted)).not.toBe(conversationIdOf(first));
    expect(await pendingMark(workerId)).toBe(0);

    await agentEnds(manager, sessionId, workerId);
    const next = await open(manager, sessionId, workerId);

    expect(typedInto(next)).toContain(`--session-id '${conversationIdOf(restarted)}'`);
    expect(carriesPrompt(next)).toBe(false);
    expect(await delivered(sessionId)).toBe(1);
  });

  it('(3) delivered, absent, no exit seen in this run: start template, no prompt, one warn line', async () => {
    const { manager, sessionId, workerId, first } = await setup();
    // A pause ends the terminal without an exit being noticed, as a server that ended first would.
    await manager.pauseSession(sessionId, 'user');
    const warnSpy = spyOn(rootLogger, 'warn');
    const spawned = ptyFactory.instances.length;
    try {
      await manager.resumeSession(sessionId);
      await settled(manager, sessionId);
      const next = ptyFactory.instances[spawned]!;

      expect(typedInto(next)).toContain(`--session-id '${conversationIdOf(first)}'`);
      expect(carriesPrompt(next)).toBe(false);
      expect(manager.getWorkerOutputBuffer(sessionId, workerId)).toContain('new process, new conversation');
      const lines = warnSpy.mock.calls.filter((call) => (call[0] as { event?: string }).event === WARN_EVENT);
      expect(lines.map((call) => call[0] as object)).toEqual([
        { event: WARN_EVENT, sessionId, workerId, reason: 'conversation_absent' },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('(4) exit seen with answer unknown: the flag is unchanged and the next start continues', async () => {
    const { manager, sessionId, workerId } = await setup();
    answer = 'unknown';

    await agentEnds(manager, sessionId, workerId);

    expect(asked).toBe(1);
    expect(await delivered(sessionId)).toBe(1);
    const next = await open(manager, sessionId, workerId);
    expect(typedInto(next)).toContain('--resume');
    expect(carriesPrompt(next)).toBe(false);
    expect(manager.getWorkerOutputBuffer(sessionId, workerId)).toContain('conversation continued');
  });

  it.each([
    { exitCode: 129, signal: undefined },
    { exitCode: 0, signal: 'SIGHUP' },
  ])('keeps the flag when the terminal ended with code $exitCode and signal $signal', async ({ exitCode, signal }) => {
    const { manager, sessionId, workerId } = await setup();

    await agentEnds(manager, sessionId, workerId, exitCode, signal);

    expect(await delivered(sessionId)).toBe(1);
  });

  it('asks nothing at the exit of an activation that did not type the prompt', async () => {
    const { manager, sessionId, workerId } = await setup();
    answer = 'exists';
    await agentEnds(manager, sessionId, workerId);
    await open(manager, sessionId, workerId);
    asked = 0;

    await agentEnds(manager, sessionId, workerId);

    expect(asked).toBe(0);
  });

  it('a session keeper that starts the agent at once delivers the unreceived prompt once across its starts', async () => {
    const relay = new AgentExitRelay();
    const { manager, sessionId, workerId } = await setup((event) => relay.push(event));
    const sent: string[] = [];
    const keeper = new ManagedSessionKeeper(
      [{ key: 'watch', sessionId, onRestart: 'go on' }],
      {
        sessions: {
          managedStartState: (s, w) => manager.managedStartState(s, w),
          restoreWorker: (s, w) => manager.restoreWorker(s, w),
          sessionExists: async () => true,
        },
        notices: {
          deliverRestartNotice: async (_s, _w, _key, prompt) => {
            sent.push(prompt);
            return { ok: true };
          },
        },
      },
      { delaysMs: [0] },
    );
    relay.connect((event) => keeper.handleExit(event));
    const answered = Promise.withResolvers<ConversationExistence>();
    answer = answered.promise;
    const started = async (count: number) => {
      while (ptyFactory.instances.length < count) await Bun.sleep(1);
      await keeper.whenIdle();
      await settled(manager, sessionId);
    };

    const first = ptyFactory.instances.length;
    await lastPty().simulateExit(1);
    // The start is due while the question about the ended agent is still open.
    await Bun.sleep(5);
    answer = 'absent';
    answered.resolve('absent');
    await started(first + 1);
    expect(carriesPrompt(lastPty())).toBe(true);
    expect(manager.initialPromptAttached(sessionId, workerId)).toBe(true);
    expect(sent).toEqual([]);
    expect(await delivered(sessionId)).toBe(1);

    answer = 'exists';
    await lastPty().simulateExit(1);
    await started(first + 2);
    expect(carriesPrompt(lastPty())).toBe(false);
    expect(manager.initialPromptAttached(sessionId, workerId)).toBe(false);
    expect(sent).toEqual(['go on']);
    keeper.stop();
  });

  it('a start by the keeper and a browser attaching at the same moment leave one terminal', async () => {
    const { manager, sessionId, workerId } = await setup();
    await agentEnds(manager, sessionId, workerId);
    const before = ptyFactory.instances.length;

    const results = await Promise.all([
      manager.restoreWorker(sessionId, workerId),
      manager.restoreWorker(sessionId, workerId),
    ]);

    expect(ptyFactory.instances).toHaveLength(before + 1);
    expect(results.filter((result) => result.success && result.wasRestored)).toHaveLength(1);
    await settled(manager, sessionId);
  });

  it('asks nothing for a pause', async () => {
    const { manager, sessionId } = await setup();

    await manager.pauseSession(sessionId, 'user');

    expect(asked).toBe(0);
  });

  it('asks nothing for an exit noticed while the session is pausing', async () => {
    const { manager, workerId } = await setup();
    const pausing = spyOn(manager, 'isPausing').mockReturnValue(true);
    try {
      await lastPty().simulateExit(0);
      await manager['workerManager'].pendingExitWork(workerId);

      expect(asked).toBe(0);
    } finally {
      pausing.mockRestore();
    }
  });

  it('asks nothing for a terminal that ends during the server shutdown', async () => {
    const { manager } = await setup();
    manager.dispose();

    await lastPty().simulateExit(0);
    await Bun.sleep(20);

    expect(asked).toBe(0);
  });

  it('a restart waits for the exit to be decided before it reads the flag', async () => {
    const { manager, sessionId, workerId } = await setup();
    const held = Promise.withResolvers<ConversationExistence>();
    answer = held.promise;
    await lastPty().simulateExit(0);
    const spawned = ptyFactory.instances.length;

    const restarting = manager.restartAgentWorker(sessionId, workerId, 'fresh');
    await Bun.sleep(30);
    expect(ptyFactory.instances).toHaveLength(spawned);
    held.resolve('absent');
    await restarting;
    await settled(manager, sessionId);

    expect(carriesPrompt(lastPty())).toBe(true);
  });

  it.each(['fresh', 'system'] as const)(
    'a %s restart reads the flag after an exit noticed during its branch rename',
    async (preference) => {
      const { manager, sessionId, workerId } = await setup();
      const held = Promise.withResolvers<ConversationExistence>();
      answer = held.promise;
      mockGit.renameBranch.mockImplementation(async () => {
        await lastPty().simulateExit(0);
        // The answer comes only after the rename has returned.
        setTimeout(() => held.resolve('absent'), 30);
      });

      await manager.restartAgentWorker(sessionId, workerId, preference, undefined, 'renamed');
      await settled(manager, sessionId);

      expect(carriesPrompt(lastPty())).toBe(true);
      expect(await pendingMark(workerId)).toBe(1);
    },
  );

  it('opening the worker waits for the exit to be decided', async () => {
    const { manager, sessionId, workerId } = await setup();
    const held = Promise.withResolvers<ConversationExistence>();
    answer = held.promise;
    await lastPty().simulateExit(0);
    while (asked === 0) await Bun.sleep(1);
    // The activation's own question is answered at once.
    answer = 'absent';
    const spawned = ptyFactory.instances.length;

    const opening = manager.restoreWorker(sessionId, workerId);
    await Bun.sleep(30);
    expect(ptyFactory.instances).toHaveLength(spawned);
    held.resolve('absent');
    await opening;
    await settled(manager, sessionId);

    expect(carriesPrompt(lastPty())).toBe(true);
  });
});
