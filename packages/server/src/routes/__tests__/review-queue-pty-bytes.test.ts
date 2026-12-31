/**
 * The bytes each review-queue route types into the source session's agent PTY,
 * over the real SessionManager and a mock PTY.
 */
import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { Hono } from 'hono';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory, type MockPty } from '../../__tests__/utils/mock-pty.js';
import { asAppContext } from '../../__tests__/test-utils.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { SessionManager } from '../../services/session-manager.js';
import { AnnotationService } from '../../services/annotation-service.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { onApiError } from '../../lib/error-handler.js';
import type { AppBindings } from '../../app-context.js';
import { reviewQueue } from '../review-queue.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(30000);

describe('review-queue PTY nudges: exact bytes', () => {
  let app: Hono<AppBindings>;
  let pty: MockPty;
  let from: number;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '', '/test/path/.keep': '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    const manager = await SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      sessionRepository: new SqliteSessionRepository(getDatabase()),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager: await AgentManager.create(new SqliteAgentRepository(getDatabase())),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup(),
    });
    const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: CLAUDE_CODE_AGENT_ID });
    pty = ptyFactory.instances.at(-1)!;
    from = pty.writtenData.length;

    const annotationService = new AnnotationService();
    annotationService.setAnnotations(
      'diff-1',
      {
        annotations: [{ file: 'src/index.ts', startLine: 1, endLine: 2, reason: 'r' }],
        summary: { totalFiles: 1, reviewFiles: 1, mechanicalFiles: 0, confidence: 'high' },
      },
      { sessionId: session.id, sourceSessionId: session.id },
    );
    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager: manager, annotationService, broadcastToApp: () => {} }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api/review-queue', reviewQueue);
    setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
  });

  afterEach(async () => {
    setSystemTime();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  /** The text is typed before the response; the Enter follows. */
  async function expectTyped(text: string) {
    expect(pty.writtenData.slice(from)).toEqual([text]);
    // Wait for the Enter itself: a fixed pause close to its delay loses on a loaded host.
    for (let i = 0; i < 400 && pty.writtenData.length < from + 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pty.writtenData.slice(from)).toEqual([text, '\r']);
  }

  const send = (path: string, method: string, body: unknown) =>
    app.request(`/api/review-queue/diff-1/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('a new comment', async () => {
    const res = await send('comments', 'POST', { file: 'src/index.ts', line: 15, body: 'Needs refactoring' });

    expect(res.status).toBe(201);
    await expectTyped(
      '\n[internal:review-comment] timestamp=2026-01-02T03:04:05.000Z session=\'Unknown session\' file=src/index.ts line=15 body=\'Needs refactoring\' intent=triage',
    );
  });

  it('a review marked done', async () => {
    const res = await send('status', 'PATCH', { status: 'completed' });

    expect(res.status).toBe(200);
    await expectTyped(
      '\n[internal:reviewed] timestamp=2026-01-02T03:04:05.000Z session=\'Unknown session\' workerId=diff-1 status=completed comments=0 intent=triage',
    );
  });
});
