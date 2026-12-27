import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import type { Kysely } from 'kysely';
import type {
  AppServerMessage,
  AuthUser,
  HookCommandResult,
  Repository,
  Worktree,
} from '@agent-console/shared';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { asAppContext, TEST_AUTH_USER } from '../../__tests__/test-utils.js';
import {
  defaultRepositoryLookup,
  defaultRepositoryEnvLookup,
} from '../../__tests__/utils/repository-lookup-mock.js';
import { onApiError } from '../../lib/error-handler.js';
import type { AppBindings } from '../../app-context.js';
import { SessionManager } from '../../services/session-manager.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../../services/agent-manager.js';
import type { RepositoryManager } from '../../services/repository-manager.js';
import type { WorktreeService } from '../../services/worktree-service.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { JobQueue } from '../../jobs/index.js';
import { registerWorktreeDeleteJobHandler } from '../../jobs/worktree-delete-job-handler.js';
import { createDatabaseForTest } from '../../database/connection.js';
import type { Database } from '../../database/schema.js';
import { api } from '../api.js';

const CONFIG_DIR = '/test/config';
const REPO_PATH = `${CONFIG_DIR}/repositories/owner/repo`;
const WORKTREE_PATH = `${REPO_PATH}/worktrees/wt-1`;
const REQUESTER = TEST_AUTH_USER.username;

const REPO: Repository = {
  id: 'repo-1',
  name: 'test-repo',
  path: REPO_PATH,
  cleanupCommand: 'echo cleanup',
  createdAt: '2024-01-01T00:00:00.000Z',
  orchestratorSessionIds: [],
  clonedSourceRepoPath: null,
};

const SHARED: AuthUser = { id: 'shared-id', username: 'shared1', homeDir: '/home/shared1' };
const userRepository = {
  findById: async (id: string) => (id === SHARED.id ? SHARED : null),
} as UserRepository;

const NO_ACCOUNT: [string, string | undefined][] = [
  ['has no createdBy', undefined],
  ['has a createdBy that matches no user', 'unknown-id'],
];

describe('Worktrees API - account that runs git in a session directory', () => {
  let db: Kysely<Database>;
  let jobQueue: JobQueue;
  let sessionManager: SessionManager;
  let app: Hono<AppBindings>;

  const findOpenPullRequest = mock(
    async (_branch: string, _cwd: string, _requestUsername: string | null) => null,
  );
  const executeHookCommand = mock<WorktreeService['executeHookCommand']>(
    async (): Promise<HookCommandResult> => ({ success: true }),
  );
  const removeWorktree = mock<WorktreeService['removeWorktree']>(async () => ({ success: true }));
  const removeOrphanedWorktree = mock<WorktreeService['removeOrphanedWorktree']>(async () => {});
  const worktree: Worktree = {
    path: WORKTREE_PATH,
    branch: 'feature-branch',
    isMain: false,
    repositoryId: REPO.id,
    index: 1,
  };
  const worktreeService = {
    listWorktrees: async () => ({ worktrees: [worktree], pathStatus: 'ok' as const }),
    isWorktreeOf: async () => true,
    executeHookCommand,
    removeWorktree,
    removeOrphanedWorktree,
  } as Partial<WorktreeService> as WorktreeService;
  const repositoryManager = {
    getRepository: (id: string) => (id === REPO.id ? REPO : undefined),
  } as Partial<RepositoryManager> as RepositoryManager;
  const broadcasts: AppServerMessage[] = [];
  let onBroadcast: (msg: AppServerMessage) => void = () => {};
  const broadcastToApp = (msg: AppServerMessage) => {
    broadcasts.push(msg);
    onBroadcast(msg);
  };

  function nextBroadcast(type: AppServerMessage['type']): Promise<AppServerMessage> {
    return new Promise((resolve) => {
      onBroadcast = (msg) => {
        if (msg.type === type) resolve(msg);
      };
    });
  }

  beforeEach(async () => {
    resetGitMocks();
    findOpenPullRequest.mockClear();
    executeHookCommand.mockClear();
    removeWorktree.mockClear();
    removeWorktree.mockImplementation(async () => ({ success: true }));
    removeOrphanedWorktree.mockClear();
    broadcasts.length = 0;
    onBroadcast = () => {};

    setupMemfs({ [`${WORKTREE_PATH}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = CONFIG_DIR;
    db = await createDatabaseForTest();
    jobQueue = new JobQueue(db);
    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(createMockPtyFactory(50000).provider, TEST_AUTH_USER),
      pathExists: async () => true,
      sessionRepository: new JsonSessionRepository(`${CONFIG_DIR}/sessions.json`),
      jobQueue,
      agentManager: await AgentManager.create(new SqliteAgentRepository(db)),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      userRepository,
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({
        repositoryManager,
        worktreeService,
        sessionManager,
        findOpenPullRequest,
        jobQueue,
        broadcastToApp,
      }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(async () => {
    await jobQueue.stop();
    await db.destroy();
    cleanupMemfs();
  });

  function createSession(createdBy: string | undefined) {
    return sessionManager.createSession(
      {
        type: 'worktree',
        locationPath: WORKTREE_PATH,
        repositoryId: REPO.id,
        worktreeId: 'feature-branch',
        agentId: CLAUDE_CODE_AGENT_ID,
      },
      { createdBy },
    );
  }

  function deleteRequest(repoId: string, query = '') {
    return app.request(
      `/api/repositories/${repoId}/worktrees/${encodeURIComponent(WORKTREE_PATH)}${query}`,
      { method: 'DELETE' },
    );
  }

  async function pull(worktreePath: string): Promise<void> {
    const completed = nextBroadcast('worktree-pull-completed');
    const res = await app.request(`/api/repositories/${REPO.id}/worktrees/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath, taskId: 'task-1' }),
    });
    expect(res.status).toBe(202);
    await completed;
  }

  function expectPullRanAs(path: string, username: string): void {
    expect(mockGit.isWorkingDirectoryClean.mock.calls).toEqual([[path, username]]);
    expect(mockGit.getCurrentBranch.mock.calls).toEqual([[path, username], [path, username]]);
    expect(mockGit.pullFastForward.mock.calls).toEqual([[path, username]]);
  }

  function expectDeletionRanAs(username: string): void {
    expect(mockGit.getCurrentBranch.mock.calls).toEqual([[WORKTREE_PATH, username]]);
    expect(findOpenPullRequest.mock.calls.map((call) => call[2])).toEqual([username]);
    expect(executeHookCommand.mock.calls.map((call) => call[4])).toEqual([username]);
    expect(removeWorktree.mock.calls.map((call) => call[3])).toEqual([username]);
  }

  describe('pull', () => {
    it("runs the clean check, branch reads and fetch as the session's account", async () => {
      await createSession(SHARED.id);

      await pull(WORKTREE_PATH);

      expectPullRanAs(WORKTREE_PATH, SHARED.username);
    });

    it.each(NO_ACCOUNT)('runs as the requester when the session %s', async (_label, createdBy) => {
      await createSession(createdBy);

      await pull(WORKTREE_PATH);

      expectPullRanAs(WORKTREE_PATH, REQUESTER);
    });

    it("runs as the requester for the repository's primary worktree with no session", async () => {
      setupMemfs({ [`${REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main' });

      await pull(REPO_PATH);

      expectPullRanAs(REPO_PATH, REQUESTER);
    });
  });

  describe('delete', () => {
    it.each(NO_ACCOUNT)('runs every step as the requester when the session %s', async (_label, createdBy) => {
      await createSession(createdBy);

      const res = await deleteRequest(REPO.id);

      expect(res.status).toBe(200);
      expectDeletionRanAs(REQUESTER);
    });

    it.each(NO_ACCOUNT)('enqueues the requester and runs as them when the session %s', async (_label, createdBy) => {
      await createSession(createdBy);
      registerWorktreeDeleteJobHandler(jobQueue, {
        deletionDeps: {
          worktreeService,
          sessionManager,
          repositoryManager,
          findOpenPullRequest,
          getCurrentBranch: mockGit.getCurrentBranch,
        },
        broadcastToApp,
      });

      const res = await deleteRequest(REPO.id, '?async=true');
      expect(res.status).toBe(202);
      const [job] = await jobQueue.getJobs({ type: 'worktree:delete' });
      expect(JSON.parse(job!.payload).requestUsername).toBe(REQUESTER);

      const completed = nextBroadcast('worktree-deletion-completed');
      await jobQueue.start();
      await completed;
      expectDeletionRanAs(REQUESTER);
    });

    it.each(NO_ACCOUNT)('removes an orphaned worktree as the requester when the session %s', async (_label, createdBy) => {
      await createSession(createdBy);

      const res = await deleteRequest('unregistered-repo');

      expect(res.status).toBe(200);
      expect(removeOrphanedWorktree.mock.calls).toEqual([[WORKTREE_PATH, REQUESTER]]);
    });

    it('returns the error when the requester is not permitted to remove', async () => {
      const session = await createSession(undefined);
      removeWorktree.mockImplementation(async () => ({ success: false, error: 'Permission denied' }));

      const res = await deleteRequest(REPO.id);

      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('Permission denied');
      expect(removeWorktree.mock.calls.map((call) => call[3])).toEqual([REQUESTER]);
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('ends the job failed and broadcasts the failure when the requester is not permitted to remove', async () => {
      const session = await createSession(undefined);
      removeWorktree.mockImplementation(async () => ({ success: false, error: 'Permission denied' }));
      registerWorktreeDeleteJobHandler(jobQueue, {
        deletionDeps: {
          worktreeService,
          sessionManager,
          repositoryManager,
          findOpenPullRequest,
          getCurrentBranch: mockGit.getCurrentBranch,
        },
        broadcastToApp,
      });

      const res = await deleteRequest(REPO.id, '?async=true');
      const { jobId } = (await res.json()) as { jobId: string };
      const failed = nextBroadcast('worktree-deletion-failed');
      await jobQueue.start();
      expect(await failed).toMatchObject({ taskId: jobId, error: 'Permission denied' });
      await jobQueue.stop();

      expect((await jobQueue.getJob(jobId))?.status).toBe('stalled');
      expect(broadcasts.map((b) => b.type)).not.toContain('worktree-deletion-completed');
      expect(removeWorktree.mock.calls.map((call) => call[3])).toEqual([REQUESTER]);
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });
  });
});
