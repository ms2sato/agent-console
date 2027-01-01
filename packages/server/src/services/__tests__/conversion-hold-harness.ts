/**
 * The real SessionManager, SQLite repositories and a mock PTY around a
 * converted session, shared by the hold's tests. Only the look at the CLI's
 * record (`canLook`, the config directory, the record) is injected.
 *
 * Import this before any production module: it installs the fs mocks.
 */
import { expect, beforeEach, afterEach, mock } from 'bun:test';
import type { Worker } from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import { SqliteTodoRepository } from '../../repositories/sqlite-todo-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SingleUserMode } from '../user-mode.js';
import type { JobQueue } from '../../jobs/index.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { SessionManager } from '../session-manager.js';
import type { ConversionTrustHoldSeams } from '../conversion-trust-hold.js';
import type { LiveConversation } from '../claude-live-session.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

const TEST_CONFIG_DIR = '/test/config';
export const QUIET_MS = 40;
export const EMBEDDED_DEF = {
  id: 'stub-embedded-agent',
  name: 'Stub Model',
  engine: 'openai-api' as const,
  isBuiltIn: false,
  provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
  createdBy: 'test-user-id',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

export const LIVE: LiveConversation = { kind: 'live', sessionId: 'conversation-1', process: '1:2' };
export const NONE: LiveConversation = { kind: 'none' };

export const conversionParams = (path = '/messages/conversion.md'): PtyNotificationParams => ({
  kind: 'internal-message',
  tag: 'internal:message',
  fields: { source: 'system', from: 'session-conversion', summary: 'CONVERSION-NOTICE', path },
  intent: 'triage',
});

export const timerParams = (action: string): PtyNotificationParams => ({
  kind: 'internal-timer',
  tag: 'internal:timer',
  fields: { timerId: action, action, fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
  intent: 'inform',
});

const ptyFactory = createMockPtyFactory(20000);
/** How many terminals the current test has spawned. */
export const spawnCount = () => ptyFactory.spawn.mock.calls.length;
export const spawnedPtys = () => ptyFactory.instances;
let importCounter = 0;
let agentManager: AgentManager;

/** An agent the hold never gates. */
export async function registerOtherAgent(): Promise<string> {
  const agent = await agentManager.registerAgent({ name: 'Other', commandTemplate: 'other {{prompt}}' });
  return agent.id;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Long enough for a quiet window, a look and a release. */
export const settle = () => sleep(QUIET_MS * 4);

export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600 && !(await condition()); i++) await sleep(5);
  expect(await condition()).toBe(true);
}

const readConfigDirDefault = async () => ({ ok: true as const, dir: '/cfg' });
export const readConfigDir = mock<NonNullable<ConversionTrustHoldSeams['readConfigDir']>>(readConfigDirDefault);
export const canLook = mock(async () => true);

/** The current test's state. */
export const h = {} as {
  manager: SessionManager;
  sharedId: string;
  ownerId: string;
  record: LiveConversation;
  /** What happened to the PTY and the stored rows, in order. */
  events: string[];
  /** How many of the next row deletions fail. */
  failDeletes: number;
};

export const readLive = mock<NonNullable<ConversionTrustHoldSeams['readLive']>>(async () => h.record);

/**
 * What a test left suspended, to be let go and awaited while the database is
 * still open, also when an assertion failed before the test released it.
 */
export const beforeClose: Array<() => Promise<unknown>> = [];

/** Set up and tear down a manager for each test of the calling suite. */
export function installConversionHoldHarness(
  options: { defaultRecordReader?: boolean; onStartupQuestionWaiting?: (sessionId: string, workerId: string) => void } = {},
): void {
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
    h.record = NONE;
    h.events = [];
    h.failDeletes = 0;
    readLive.mockReset();
    readLive.mockImplementation(async () => h.record);
    readConfigDir.mockReset();
    readConfigDir.mockImplementation(readConfigDirDefault);
    canLook.mockReset();
    canLook.mockImplementation(async () => true);

    const users = new SqliteUserRepository(getDatabase());
    h.sharedId = (await users.upsertByOsUid(7001, 'shared1', '/home/shared1')).id;
    h.ownerId = (await users.upsertByOsUid(7002, 'alice', '/home/alice')).id;

    const repository = new SqliteDeferredWorkerNotificationRepository(getDatabase());
    const deleteByIds = repository.deleteByIds.bind(repository);
    repository.deleteByIds = async (ids) => {
      if (ids.length > 0) {
        if (h.failDeletes > 0) {
          h.failDeletes -= 1;
          throw new Error('delete failed');
        }
        h.events.push('delete');
      }
      return deleteByIds(ids);
    };

    const module = await import(`../session-manager.js?v=trust-${++importCounter}`) as typeof import('../session-manager.js');
    h.manager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      onStartupQuestionWaiting: options.onStartupQuestionWaiting,
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      db: getDatabase(),
      deferredNotificationRepository: repository,
      todoRepository: new SqliteTodoRepository(getDatabase()),
      userRepository: users,
      sharedAccountLookup: { isSharedUserId: (id) => id === h.sharedId },
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      jobQueue: { enqueue: async () => 'job-id', wake: () => {} } as unknown as JobQueue,
      embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === EMBEDDED_DEF.id ? EMBEDDED_DEF : undefined) },
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({ mapping: () => ({ name: 'test-repo', path: '/test/repo' }) }),
      readiness: { minOutputBytes: 100, settleMs: 30, capMs: 10_000 },
      // As in production, a terminal that is ready is quiet enough to type into: the settle above stands for the
      // production one, which exceeds the gate's quiet time.
      notificationIdleGate: { quietMs: 0, answerQuietMs: 0 },
      conversionTrustHold: {
        canLook,
        readConfigDir,
        readLive: options.defaultRecordReader ? undefined : readLive,
        quietMs: QUIET_MS,
        submitSettleMs: 200,
      },
    });
  });

  afterEach(async () => {
    await Promise.allSettled(beforeClose.splice(0).map((release) => release()));
    h.manager.disposeConversionHolds();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });
}

export const rowsOf = (sessionId: string) => new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);
export const openTodos = (sessionId: string) => new SqliteTodoRepository(getDatabase()).list({ status: 'open', sessionId });
export const allTodos = (sessionId: string) => new SqliteTodoRepository(getDatabase()).list({ sessionId });

export function internalAgent(sessionId: string, workerId: string) {
  const worker = h.manager.getWorker(sessionId, workerId);
  if (!worker || worker.type !== 'agent') throw new Error('no agent worker');
  return worker;
}

export const ptyOf = (sessionId: string, workerId: string) => internalAgent(sessionId, workerId).pty as MockPty;
export const listeners = (sessionId: string, workerId: string) => internalAgent(sessionId, workerId).postInjectionOutputWaiters.size;
export const ready = (pty: MockPty) => pty.simulateData('x'.repeat(200));

/** Every write of the PTY from `from`, without the delayed Enter. */
export const typed = (pty: MockPty, from: number) => pty.writtenData.slice(from).filter((data) => data !== '\r');

export function watch(pty: MockPty) {
  const write = pty.write.bind(pty);
  pty.write = (data: string) => {
    if (data.includes('[internal:paused-digest]')) h.events.push('write');
    write(data);
  };
}

export async function createSession(options: { createdBy?: string; agentId?: string; embedded?: boolean } = {}) {
  const session = await h.manager.createSession(
    {
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
      ...(options.embedded ? { embeddedAgentId: EMBEDDED_DEF.id } : { agentId: options.agentId ?? CLAUDE_CODE_AGENT_ID }),
    },
    { createdBy: options.createdBy ?? h.sharedId, initiatedBy: h.ownerId },
  );
  return session;
}

export const workerOfType = (session: { workers: Worker[] }, type: Worker['type']) => session.workers.find((w) => w.type === type)!;

/**
 * A converted session as the resume finds it: paused, with the completion
 * message stored, then resumed. The new CLI has printed enough to be flushed.
 */
export async function resumed(options: { createdBy?: string; emit?: boolean; before?: (pty: MockPty) => void } = {}) {
  const session = await createSession({ createdBy: options.createdBy });
  const workerId = workerOfType(session, 'agent').id;
  await h.manager.pauseSession(session.id, 'user');
  await h.manager.deliverWorkerNotification(session.id, workerId, conversionParams(), { sourceId: '/messages/conversion.md' });
  await h.manager.resumeSession(session.id);
  const pty = ptyOf(session.id, workerId);
  watch(pty);
  const from = pty.writtenData.length;
  options.before?.(pty);
  if (options.emit !== false) ready(pty);
  return { session, workerId, pty, from };
}

/** {@link resumed}, waited until the worker is held and the user was told. */
export async function held(options: { createdBy?: string } = {}) {
  const setup = await resumed(options);
  await until(async () => (await openTodos(setup.session.id)).length === 1);
  return setup;
}

/** Answer the prompt: the CLI records its conversation and prints. */
export function answer(pty: MockPty) {
  h.record = LIVE;
  pty.simulateData('the conversation');
}
