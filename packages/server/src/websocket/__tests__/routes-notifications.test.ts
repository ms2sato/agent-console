import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type { ExitReason, Worker } from '@agent-console/shared';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';

import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SqliteSessionRepository } from '../../repositories/index.js';
import { SqliteRepositoryRepository } from '../../repositories/sqlite-repository-repository.js';
import { SessionManager } from '../../services/session-manager.js';
import { RepositoryManager } from '../../services/repository-manager.js';
import { AgentManager } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { EmbeddedAgentManager } from '../../services/embedded-agent-manager.js';
import { SqliteEmbeddedAgentRepository } from '../../repositories/sqlite-embedded-agent-repository.js';
import { NotificationManager } from '../../services/notifications/notification-manager.js';
import { SlackHandler } from '../../services/notifications/slack-handler.js';
import { RepositorySlackIntegrationService } from '../../services/notifications/repository-slack-integration-service.js';
import { setupWebSocketRoutes } from '../routes.js';
import type { AppContext } from '../../app-context.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { asUpgradeWebSocket, createIdlePrepareState } from './ws-test-helpers.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';

const TEST_CONFIG_DIR = '/test/config';

/**
 * Create a no-op upgradeWebSocket stub for tests that only need setupWebSocketRoutes
 * to register callbacks (not actually handle WebSocket connections).
 */
function createUpgradeWebSocketStub(): Parameters<typeof setupWebSocketRoutes>[1] {
  return asUpgradeWebSocket((handler: unknown) => handler);
}

describe('WebSocket routes notifications', () => {
  const ptyFactory = createMockPtyFactory(10000);
  let testJobQueue: JobQueue | null = null;
  let sessionManager: SessionManager;
  let notificationManager: NotificationManager;
  let appContext: AppContext;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    ptyFactory.reset();

    resetProcessMock();
    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase());
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());
    const sessionRepository = new SqliteSessionRepository(getDatabase());
    const agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    const embeddedAgentManager = await EmbeddedAgentManager.create(new SqliteEmbeddedAgentRepository(getDatabase()));
    notificationManager = new NotificationManager(new SlackHandler(new RepositorySlackIntegrationService(getDatabase())));
    sessionManager = await SessionManager.create({
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });
    const repositoryRepository = new SqliteRepositoryRepository(getDatabase());
    const repositoryManager = await RepositoryManager.create({ repository: repositoryRepository, jobQueue: testJobQueue });

    appContext = { sessionManager, notificationManager, agentManager, embeddedAgentManager, repositoryManager, conversionPrepareState: createIdlePrepareState() } as AppContext;
  });

  afterEach(async () => {
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }

    await closeDatabase();
    cleanupMemfs();
  });

  it('should include repository info for worktree session worker exits', async () => {
    const app = new Hono();
    await setupWebSocketRoutes(app, createUpgradeWebSocketStub(), appContext);
    const onWorkerExitSpy = spyOn(notificationManager, 'onWorkerExit');

    const session = await sessionManager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'main',
      agentId: 'claude-code',
    });
    const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

    const pty = ptyFactory.instances[0];
    expect(pty).toBeDefined();
    pty.simulateExit(0);

    expect(onWorkerExitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: session.id,
        worktreeId: 'main',
        repositoryId: 'repo-1',
      }),
      { id: agentWorker.id },
      0
    );
  });

  it.each([
    ['exits', async (_sessionId: string) => { await ptyFactory.instances[0].simulateExit(1); }],
    ['is paused', async (sessionId: string) => { await sessionManager.pauseSession(sessionId); }],
    ['is deleted', async (sessionId: string) => { await sessionManager.deleteSession(sessionId); }],
  ])('sends no idle notification when the session of an asking agent %s', async (_name, end) => {
    const manager = new NotificationManager(
      new SlackHandler(new RepositorySlackIntegrationService(getDatabase())),
      {
        debounceSeconds: 0.02,
        triggers: {
          'agent:waiting': true,
          'agent:idle': true,
          'agent:active': true,
          'worker:exited': true,
          'worker:error': true,
        },
      },
    );
    const sent: string[] = [];
    manager['sendNotification'] = async (_session, _worker, event) => { sent.push(event.type); };
    appContext.notificationManager = manager;
    await setupWebSocketRoutes(new Hono(), createUpgradeWebSocketStub(), appContext);

    // A worktree session: a quick session cannot be paused.
    const session = await sessionManager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'main',
      agentId: 'claude-code',
    });
    const worker = session.workers.find((w: Worker) => w.type === 'agent')!;
    ptyFactory.instances[0].simulateData('Do you want to proceed?');
    // The idle notification of the activation may go first.
    for (let i = 0; i < 300 && !sent.includes('agent:waiting'); i++) await Bun.sleep(5);
    expect(sent).toContain('agent:waiting');
    sent.length = 0;
    const onActivityChange = spyOn(manager, 'onActivityChange');

    await end(session.id);

    expect(onActivityChange).not.toHaveBeenCalled();
    expect(manager.hasPendingDebounceForTest(session.id, worker.id)).toBe(false);
    await Bun.sleep(60);
    expect(sent).toEqual(['worker:exited']);
  });

  /**
   * Idle eviction: an evicted worker's subprocess exit is a deliberate resource
   * decision the user is meant not to notice (the next message wakes it), so it
   * must not reach the notification pipeline. Notifying would ping the owner
   * once per idle threshold, per idle worker, forever.
   *
   * The registered callback is captured at wiring time rather than driven
   * through a real eviction, because the branch under test is routes.ts's own
   * dispatch, not the service that decides the reason.
   */
  describe('worker-exit notification by exit reason', () => {
    async function captureGlobalWorkerExitCallback(): Promise<
      (sessionId: string, workerId: string, exitCode: number, reason: ExitReason) => void
    > {
      const setSpy = spyOn(sessionManager, 'setGlobalWorkerExitCallback');
      const app = new Hono();
      await setupWebSocketRoutes(app, createUpgradeWebSocketStub(), appContext);
      expect(setSpy).toHaveBeenCalled();
      return setSpy.mock.calls[0][0];
    }

    it('suppresses the notification for an `evicted` exit', async () => {
      const onExit = await captureGlobalWorkerExitCallback();
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const onWorkerExitSpy = spyOn(notificationManager, 'onWorkerExit');

      onExit(session.id, worker.id, 0, 'evicted');

      expect(onWorkerExitSpy).not.toHaveBeenCalled();
    });

    it('still notifies for `managed` and `unexpected` exits', async () => {
      const onExit = await captureGlobalWorkerExitCallback();
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const onWorkerExitSpy = spyOn(notificationManager, 'onWorkerExit');

      onExit(session.id, worker.id, 0, 'managed');
      onExit(session.id, worker.id, 1, 'unexpected');

      expect(onWorkerExitSpy).toHaveBeenCalledTimes(2);
    });
  });

  it('should set repository info to null for quick session worker exits', async () => {
    const app = new Hono();
    await setupWebSocketRoutes(app, createUpgradeWebSocketStub(), appContext);
    const onWorkerExitSpy = spyOn(notificationManager, 'onWorkerExit');

    const session = await sessionManager.createSession({
      type: 'quick',
      locationPath: '/test/path',
      agentId: 'claude-code',
    });
    const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

    const pty = ptyFactory.instances[0];
    expect(pty).toBeDefined();
    pty.simulateExit(0);

    expect(onWorkerExitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: session.id,
        worktreeId: null,
        repositoryId: null,
      }),
      { id: agentWorker.id },
      0
    );
  });
});
