/**
 * The real SessionManager, SQLite repositories and a mock PTY around one agent
 * worker, shared by the tests of the question about its current conversation.
 * Only the question's answer is injected.
 *
 * Import this before any production module: it installs the fs mocks.
 */
import { expect, beforeEach, afterEach } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import type { InternalAgentWorker } from '../worker-types.js';
import type { SessionManager } from '../session-manager.js';

type SessionManagerOptions = Parameters<typeof SessionManager.create>[0];
import type {
  AskCurrentConversation,
  CurrentConversation,
  CurrentConversationQuestion,
} from '../agents/current-conversation.js';

const TEST_CONFIG_DIR = '/test/config';
export const LIVE_ID = 'live-conversation';
export const known = (id: string): CurrentConversation => ({ kind: 'known', id, process: '4321:777' });
export const ptyFactory = createMockPtyFactory(60000);
let importCounter = 0;

/** The current test's state. */
export const h = {} as {
  agentManager: AgentManager;
  sessionRepository: SqliteSessionRepository;
  asked: CurrentConversationQuestion[];
  /** How the next questions are answered. */
  answer: AskCurrentConversation;
};

let jobQueue: JobQueue;

/** Set up and tear down the database and fakes for each test of the calling suite. */
export function installCurrentConversationHarness(): void {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    h.asked = [];
    h.answer = async () => known(LIVE_ID);
    h.agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    h.sessionRepository = new SqliteSessionRepository(getDatabase());
    jobQueue = new JobQueue(getDatabase());
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });
}

export async function setup(askImpl?: AskCurrentConversation, createdBy?: string, currentConversationTimeoutMs?: number, extra: Partial<SessionManagerOptions> = {}) {
  const module = (await import(`../session-manager.js?v=current-conversation-${++importCounter}`)) as typeof import('../session-manager.js');
  const manager = await module.SessionManager.create({
    sessionRepository: h.sessionRepository,
    db: getDatabase(),
    jobQueue,
    userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
    pathExists: async () => true,
    assertSpawnCwdFn: async () => {},
    runAsUserImpl: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false }),
    agentManager: h.agentManager,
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
    currentConversationTimeoutMs,
    askCurrentConversation: async (question) => {
      h.asked.push(question);
      return (askImpl ?? h.answer)(question);
    },
    ...extra,
  });
  const session = await manager.createSession({
    type: 'worktree',
    locationPath: '/test/path',
    repositoryId: 'repo-1',
    worktreeId: 'feature',
    agentId: CLAUDE_CODE_AGENT_ID,
  }, createdBy ? { createdBy } : undefined);
  const sessionId = session.id;
  const workerId = session.workers.find((w) => w.type === 'agent')!.id;
  await settled(manager, sessionId);
  const worker = agentWorker(manager, sessionId, workerId);
  return { manager, sessionId, workerId, worker, storedId: worker.sdkSessionId! };
}

export async function settled(manager: SessionManager, sessionId: string) {
  while (manager.hasSessionSaveEntry(sessionId)) await Bun.sleep(1);
}

export function agentWorker(
  manager: SessionManager,
  sessionId: string,
  workerId: string,
): InternalAgentWorker & { claudeConfigDir?: string } {
  const worker = manager.getWorker(sessionId, workerId);
  if (!worker || worker.type !== 'agent') throw new Error('no agent worker');
  return worker;
}

export async function savedId(sessionId: string, workerId: string) {
  const row = await h.sessionRepository.findById(sessionId);
  const worker = row!.workers.find((w) => w.id === workerId)!;
  return worker.type === 'agent' ? worker.sdkSessionId : undefined;
}

export const typedInto = (pty: MockPty) => pty.writtenData.join('');

export async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

/**
 * A manager whose poll timer is the test's: `tick()` runs one tick and resolves
 * when its reads and saves are done. The answer is `h.answer`.
 */
export async function setupPolled(extra: Partial<SessionManagerOptions> = {}) {
  const timers: { tick: () => Promise<void>; intervalMs: number; stopped: boolean }[] = [];
  const base = await setup(undefined, undefined, undefined, {
    startCurrentConversationPoll: (tick, intervalMs) => {
      const timer = { tick, intervalMs, stopped: false };
      timers.push(timer);
      return () => {
        timer.stopped = true;
      };
    },
    ...extra,
  });
  const tick = () => {
    expect(timers).toHaveLength(1);
    return timers[0]!.tick();
  };
  return { ...base, timers, tick };
}

export function typeInto(manager: SessionManager, sessionId: string, workerId: string) {
  expect(manager.writeWorkerInput(sessionId, workerId, 'x', 'human')).toBe(true);
}

export async function addWorker(manager: SessionManager, sessionId: string, type: 'agent' | 'terminal') {
  const request = type === 'agent' ? ({ type, agentId: CLAUDE_CODE_AGENT_ID } as const) : ({ type } as const);
  const created = await manager.createWorker(sessionId, request);
  await settled(manager, sessionId);
  return created!.id;
}
