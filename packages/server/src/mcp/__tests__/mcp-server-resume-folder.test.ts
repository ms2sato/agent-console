/**
 * `resume_session` when the folder of the paused target is not available. Only
 * what that call reads is real; the other `createMcpApp` dependencies are left
 * out.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/job-queue.js';
import type { FolderCheck } from '../../lib/folder-check.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { AgentManager } from '../../services/agent-manager.js';
import { SessionManager } from '../../services/session-manager.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { McpTokenRegistry } from '../mcp-auth.js';
import { createMcpApp } from '../mcp-server.js';
import { initializeMcp, callTool, parseToolResult } from './mcp-protocol-test-helpers.js';

const CONFIG_DIR = '/test/config-resume-folder';

type McpDependencies = Parameters<typeof createMcpApp>[0];

describe('resume_session: the folder of the paused target is not available', () => {
  const ptyFactory = createMockPtyFactory();
  let jobQueue: JobQueue;
  let sessionManager: SessionManager;
  let folderCheck: FolderCheck;

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${CONFIG_DIR}/.keep`]: '', '/test/repo/.git/HEAD': 'ref: refs/heads/main' });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    await initializeDatabase(':memory:');
    jobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    resetGitMocks();
    ptyFactory.reset();
    folderCheck = { outcome: 'ok' };
    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      checkFolder: async () => folderCheck,
      sessionRepository: new JsonSessionRepository(`${CONFIG_DIR}/sessions.json`),
      jobQueue,
      agentManager: await AgentManager.create(new SqliteAgentRepository(getDatabase())),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: { getRepositoryInfo: () => undefined, getWorktreeIndexNumber: async () => 0 },
    });
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  async function createSession(worktreeId: string, parentSessionId?: string): Promise<string> {
    const session = await sessionManager.createSession({
      type: 'worktree',
      locationPath: '/test/repo',
      repositoryId: 'repo-1',
      worktreeId,
      agentId: 'claude-code-builtin',
      parentSessionId,
    });
    return session.id;
  }

  for (const [folder, message] of [
    [{ outcome: 'missing' }, "This session's folder was not found. Put it back, then resume again."],
    [
      { outcome: 'unknown', code: 'EIO' },
      "This session's folder could not be read (EIO). Fix the access, then resume again.",
    ],
  ] as const) {
    it(`answers an error result with the ${folder.outcome} sentence`, async () => {
      const parentId = await createSession('main');
      const childId = await createSession('feature', parentId);
      await sessionManager.pauseSession(childId);
      folderCheck = folder;

      const repositoryManager: Partial<McpDependencies['repositoryManager']> = { getRepository: () => undefined };
      const app = createMcpApp({
        sessionManager,
        repositoryManager: repositoryManager as McpDependencies['repositoryManager'],
        mcpAuthMode: 'off',
      } as Partial<McpDependencies> as McpDependencies);
      const mcpSessionId = await initializeMcp(app);

      const response = await callTool(
        app,
        mcpSessionId,
        'resume_session',
        { sessionId: childId, fromSessionId: parentId },
        2,
      );

      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(message);
      expect(sessionManager.getSession(childId)).toBeUndefined();
    });
  }
});
