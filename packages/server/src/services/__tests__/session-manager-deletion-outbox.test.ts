import { describe, it, expect, beforeEach, afterEach, spyOn, setSystemTime } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { rootLogger } from '../../lib/logger.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type { DeferredWorkerNotificationRecord } from '../../repositories/deferred-worker-notification-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { SessionManager } from '../session-manager.js';
import type { NotificationOutbox } from '../notification-outbox.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

/**
 * A deletion that fails before the session row is gone restores the session, so the notification outbox
 * keeps what it recorded for it and delivers it once the deletion has settled. Ownership ends only when
 * the row delete has committed (docs/design/session-pause-resume.md, "Notification outbox", Lifecycle).
 * Real SessionManager, real NotificationOutbox, real SQLite; only the session row's delete can be made
 * to throw.
 */

const TEST_CONFIG_DIR = '/test/config';
const LONG_RETRY = { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] };

function timerParams(action: string): PtyNotificationParams {
  return {
    kind: 'internal-timer',
    tag: 'internal:timer',
    fields: { timerId: 't1', action, fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
    intent: 'inform',
  } as PtyNotificationParams;
}

const ptyFactory = createMockPtyFactory(30000);
let importCounter = 0;
let agentManager: AgentManager;

async function until(condition: () => boolean | Promise<boolean>, attempts = 400): Promise<void> {
  for (let i = 0; i < attempts && !(await condition()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await condition()).toBe(true);
}

const settle = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The session row's delete, made to fail (optionally after a gate) without touching anything else. */
class FailableSessionRepository extends SqliteSessionRepository {
  failDelete = false;
  /** While set, a delete waits for it before it fails or succeeds. */
  gate: Promise<void> | null = null;
  deleteStarted = 0;

  override async delete(...args: Parameters<SqliteSessionRepository['delete']>): Promise<void> {
    this.deleteStarted += 1;
    if (this.gate) await this.gate;
    if (this.failDelete) throw new Error('row delete failed');
    return super.delete(...args);
  }
}

describe('SessionManager: the notification outbox across a deletion', () => {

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
    setSystemTime();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function setup() {
    const sessionRepository = new FailableSessionRepository(getDatabase());
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    const manager: SessionManager = await module.SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      // The production quiet time (2 s) is longer than these tests wait for a row to go.
      notificationIdleGate: { quietMs: 50 },
      sessionRepository,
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
      readiness: { minOutputBytes: 100, settleMs: 20, capMs: 150 },
      jobQueue: new JobQueue(getDatabase()),
      notificationRetry: LONG_RETRY,
    });
    const outbox = (manager as unknown as { notificationOutbox: NotificationOutbox }).notificationOutbox;
    return { manager, sessionRepository, outbox };
  }

  const rowsOf = (sessionId: string): Promise<DeferredWorkerNotificationRecord[]> =>
    new SqliteDeferredWorkerNotificationRepository(getDatabase()).listBySession(sessionId);

  /** A session with a started agent worker whose terminal can be taken away and re-attached. */
  async function sessionWithPtyAgent(manager: SessionManager) {
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
      agentId: 'claude-code',
    });
    const agent = session.workers.find((w) => w.type === 'agent')!;
    const internal = manager.getWorker(session.id, agent.id);
    if (!internal || internal.type !== 'agent') throw new Error('not an agent worker');
    // Enough output to pass the readiness floor, then quiet.
    const start = async () => {
      const pty = ptyFactory.instances.find((p) => p === internal.pty);
      if (!pty) throw new Error('the worker has no terminal made by the fixture');
      pty.simulateData('x'.repeat(200));
      await manager.waitForWorkerReady(session.id, agent.id);
    };
    await start();
    return {
      session,
      agent,
      lose: () => { internal.pty = null; },
      attach: async () => {
        await manager.restoreWorker(session.id, agent.id);
        await start();
      },
    };
  }

  const allWrites = (): string => ptyFactory.instances.map((p: MockPty) => p.writtenData.join('')).join('');
  const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
  const ownedCount = (outbox: NotificationOutbox): number =>
    (outbox as unknown as { owned: Map<string, unknown> }).owned.size;

  it('a deletion that fails restores the session, and a notice recorded for a terminal that was not attached is delivered once when it attaches', async () => {
    const { manager, sessionRepository, outbox } = await setup();
    const { session, agent, lose, attach } = await sessionWithPtyAgent(manager);
    lose();
    expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('SURVIVES'))).toEqual({ ok: true, queued: true });
    expect(await rowsOf(session.id)).toHaveLength(1);

    sessionRepository.failDelete = true;
    await expect(manager.deleteSession(session.id)).rejects.toThrow('row delete failed');
    expect(manager.getSession(session.id)).toBeDefined();
    expect(await rowsOf(session.id)).toHaveLength(1);
    // The kick after the failed deletion re-armed the worker's retry; the timers were cleared when the session left memory.
    expect(outbox.pendingRetryCount()).toBe(1);

    await attach();

    await until(async () => (await rowsOf(session.id)).length === 0);
    expect(countOf(allWrites(), 'action=SURVIVES')).toBe(1);
  });

  it('a deletion that succeeds ends the outbox ownership and the retry state; a later kick attempts nothing', async () => {
    const { manager, outbox } = await setup();
    const { session, agent, lose } = await sessionWithPtyAgent(manager);
    lose();
    expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('GONE'))).toEqual({ ok: true, queued: true });
    expect(outbox.pendingRetryCount()).toBe(1);
    expect(ownedCount(outbox)).toBe(1);
    const writesBefore = allWrites();

    await manager.deleteSession(session.id);

    expect(outbox.pendingRetryCount()).toBe(0);
    expect(ownedCount(outbox)).toBe(0);
    expect(await rowsOf(session.id)).toHaveLength(0);

    outbox.kickSession(session.id, [agent.id]);
    await settle(50);

    expect(allWrites()).toBe(writesBefore);
    expect(outbox.pendingRetryCount()).toBe(0);
  });

  it('a deletion that fails with no waiting row attempts nothing and the outbox logs no warning', async () => {
    const { manager, sessionRepository, outbox } = await setup();
    const { session } = await sessionWithPtyAgent(manager);
    const writesBefore = allWrites();
    const warnSpy = spyOn(rootLogger, 'warn');
    try {
      warnSpy.mockClear();
      sessionRepository.failDelete = true;
      await expect(manager.deleteSession(session.id)).rejects.toThrow('row delete failed');
      await settle(50);

      // rootLogger is process-global: another file's un-disposed manager can warn
      // late, so only warns carrying this test's own session id count.
      const outboxWarns = warnSpy.mock.calls
        .filter((c) => (c[0] as { sessionId?: string } | undefined)?.sessionId === session.id)
        .map((c) => String(c[1]))
        .filter((m) => /notification outbox|waiting notification/i.test(m));
      expect(outboxWarns).toEqual([]);
      expect(allWrites()).toBe(writesBefore);
      expect(outbox.pendingRetryCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a worker deletion that fails delivers what was held meanwhile once, with no new notice or timer', async () => {
    const { manager } = await setup();
    const { session, agent } = await sessionWithPtyAgent(manager);
    // Holds the deletion before its terminal is told to end, so the terminal stays attached until released.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    manager['workerManager']['listDescendantPidsImpl'] = async () => {
      await gate;
      return [];
    };
    const internal = manager.getWorker(session.id, agent.id);
    if (internal?.type !== 'agent') throw new Error('not an agent worker');
    const pty = ptyFactory.instances.find((p) => p === internal.pty);
    if (!pty) throw new Error('no terminal');
    pty.kill = () => { throw new Error('kill failed'); };
    // Past the quiet time, so that only the deletion can hold the notice back.
    await settle(100);

    const deleted = manager.deleteWorker(session.id, agent.id);
    expect(await manager.deliverWorkerNotification(session.id, agent.id, timerParams('HELD'))).toEqual({ ok: true, queued: true });
    expect(allWrites()).not.toContain('action=HELD');
    release();
    await expect(deleted).rejects.toThrow('kill failed');

    await until(async () => (await rowsOf(session.id)).length === 0);
    expect(countOf(allWrites(), 'action=HELD')).toBe(1);
  });

  it('a force that replaces a failing delete kicks the workers once, after the force has settled and not in between', async () => {
    const { manager, sessionRepository, outbox } = await setup();
    const { session, agent } = await sessionWithPtyAgent(manager);
    const kickSession = spyOn(outbox, 'kickSession');
    let release!: () => void;
    sessionRepository.gate = new Promise<void>((resolve) => { release = resolve; });
    sessionRepository.failDelete = true;

    const first = manager.deleteSession(session.id).then(() => 'deleted', (err: Error) => err.message);
    await until(() => sessionRepository.deleteStarted === 1);
    const force = manager.forceDeleteSession(session.id).then(() => 'deleted', (err: Error) => err.message);
    sessionRepository.gate = null;
    release();

    expect(await first).toBe('row delete failed');
    expect(kickSession).toHaveBeenCalledTimes(0);

    expect(await force).toBe('row delete failed');
    expect(kickSession).toHaveBeenCalledTimes(1);
    expect(kickSession.mock.calls[0][0]).toBe(session.id);
    expect(kickSession.mock.calls[0][1]).toContain(agent.id);
  });

  it('a notice that arrives while the deletion is in flight is not recorded and gets today\'s refusal', async () => {
    const { manager } = await setup();
    const { session, agent, lose } = await sessionWithPtyAgent(manager);
    lose();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    manager.setConditionalWakeupCleanupCallback(async () => {
      reached = true;
      await gate;
    });

    const deletion = manager.deleteSession(session.id);
    await until(() => reached);
    expect(manager.isDeleting(session.id)).toBe(true);
    expect(manager.getSession(session.id)).toBeDefined();

    const result = await manager.deliverWorkerNotification(session.id, agent.id, timerParams('DURING'));

    expect(result).toMatchObject({ ok: false, reason: 'pty-inactive' });
    expect(await rowsOf(session.id)).toHaveLength(0);
    release();
    await deletion;
  });
});
