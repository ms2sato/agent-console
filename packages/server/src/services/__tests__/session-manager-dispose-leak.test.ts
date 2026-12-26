import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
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
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { SessionManager } from '../session-manager.js';
import type { NotificationOutbox } from '../notification-outbox.js';

/**
 * A SessionManager created by a test is disposed after that test by the server test preload
 * (a live-session-manager registry plus a global afterEach). Two ordered tests, real SQLite:
 * the first leaves a pending outbox retry and one in-flight readiness wait on a manager kept in
 * module scope and creates no teardown of its own; the next two assert both are gone.
 *
 * Reach, measured by mutation (each failing test is named):
 * - remove the preload afterEach: "has no outbox retry left" and "never fires its readiness cap" both fail
 *   (the same two fail on a tree without the fix, which is the leak this file pins);
 * - remove cancelReadinessWaits() from SessionManager.dispose(): only "never fires its readiness cap" fails;
 * - remove the registry add in SessionManager.create: "has no outbox retry left" and "never fires its
 *   readiness cap" both fail.
 */

const TEST_CONFIG_DIR = '/test/config';
const LONG_RETRY = { ptyMs: 3_600_000, embeddedOffsetsMs: [3_600_000] };
// Long enough that the cap cannot elapse before the third test runs, even on a loaded runner: the cap only
// fires inside the third test's settle window, so the pin does not depend on timing between tests.
const CAP_MS = 1000;

const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const timerParams = (action: string): PtyNotificationParams => ({
  kind: 'internal-timer',
  tag: 'internal:timer',
  fields: { timerId: 't1', action, fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
  intent: 'inform',
} as PtyNotificationParams);

// Module scope on purpose: it is what outlives the first test.
let leaked: { outbox: NotificationOutbox; sessionId: string } | undefined;
// Recording starts before the first test creates the wait and ends after the last assertion.
let warnSpy: Mock<typeof rootLogger.warn>;

describe('SessionManager created by a test is disposed after it', () => {
  beforeAll(() => {
    warnSpy = spyOn(rootLogger, 'warn');
  });

  afterAll(() => {
    warnSpy.mockRestore();
  });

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

  it('leaves a pending outbox retry and an in-flight readiness wait behind (no teardown here)', async () => {
    const { SessionManager: Manager } = await import('../session-manager.js');
    const manager: SessionManager = await Manager.create({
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
      notificationRetry: LONG_RETRY,
    });
    const session = await manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'branch-leak',
      agentId: 'claude-code',
    });
    // An agent worker without a terminal: the notice waits in the outbox.
    const refused = (await manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Refused' }))!;
    const internalRefused = manager.getWorker(session.id, refused.id);
    if (!internalRefused || !('pty' in internalRefused)) throw new Error('not a PTY worker');
    internalRefused.pty = null;
    expect(await manager.deliverWorkerNotification(session.id, refused.id, timerParams('LEAK'))).toEqual({ ok: true, queued: true });

    const outbox = (manager as unknown as { notificationOutbox: NotificationOutbox }).notificationOutbox;
    expect(outbox.pendingRetryCount()).toBeGreaterThan(0);

    const agent = session.workers.find((w) => w.type === 'agent')!;
    void manager.waitForWorkerReady(session.id, agent.id);
    leaked = { outbox, sessionId: session.id };
  });

  it('the previous test\'s manager has no outbox retry left', async () => {
    expect(leaked).toBeDefined();
    expect(leaked!.outbox.pendingRetryCount()).toBe(0);
  });

  it('the previous test\'s manager never fires its readiness cap', async () => {
    expect(leaked).toBeDefined();
    await settle(CAP_MS * 1.5);
    const own = warnSpy.mock.calls.filter((c) => (c[0] as { sessionId?: string } | undefined)?.sessionId === leaked!.sessionId);
    expect(own.map((c) => String(c[1]))).toEqual([]);
  });
});
