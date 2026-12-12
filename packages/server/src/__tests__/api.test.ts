import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { Hono } from 'hono';
import * as fs from 'fs';
import type {
  Session,
  Repository,
  Worktree,
  AgentDefinition,
  Worker,
  HookCommandResult,
  WorktreeDeletePayload,
} from '@agent-console/shared';
import { setupMemfs, cleanupMemfs, createMockGitRepoFiles } from './utils/mock-fs-helper.js';
import * as osUserLookup from '../services/os-user-lookup.js';
import { mockProcess, resetProcessMock } from './utils/mock-process-helper.js';
import { createMockPtyFactory } from './utils/mock-pty.js';
import { mockGit, GitError } from './utils/mock-git-helper.js';
import { createMockSystemCapabilities } from './utils/mock-system-capabilities-helper.js';

// Set up test config directory BEFORE any service imports to ensure
// services use the test config path when their modules are loaded
const TEST_CONFIG_DIR = '/test/config';
process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

// =============================================================================
// Infrastructure Mocks (must be before any service imports)
// =============================================================================

// Note: process-utils is mocked via mock-process-helper.js (imported above)

// Mock session-metadata-suggester to avoid running actual agent commands
const mockSuggestSessionMetadata = mock(async () => ({
  branch: 'suggested-branch',
  title: 'Suggested Title',
}));

// github-pr-service mocks (injected via AppContext)
const mockFindOpenPullRequest = mock(async () => null as { number: number; title: string } | null);
const mockFetchPullRequestUrl = mock(async () => null as string | null);

// =============================================================================
// Bun.spawn mock for hook command tests (executeHookCommand in worktree-service)
// =============================================================================
const originalBunSpawn = Bun.spawn;
let bunSpawnCalls: Array<{ args: string[]; options: Record<string, unknown> }> = [];
let mockBunSpawnResult: {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
} | null = null;

function setMockBunSpawnResult(stdout: string, exitCode = 0, stderr = '') {
  mockBunSpawnResult = {
    exited: Promise.resolve(exitCode),
    stdout: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(stdout));
        controller.close();
      },
    }),
    stderr: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(stderr));
        controller.close();
      },
    }),
  };
}

function installBunSpawnMock() {
  bunSpawnCalls = [];
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((args: string[], options?: Record<string, unknown>) => {
    bunSpawnCalls.push({ args, options: options || {} });
    return mockBunSpawnResult;
  }) as typeof Bun.spawn;
}

function restoreBunSpawn() {
  (Bun as { spawn: typeof Bun.spawn }).spawn = originalBunSpawn;
  mockBunSpawnResult = null;
  bunSpawnCalls = [];
}

// Note: We use the real database connection module with in-memory SQLite.
// This avoids mock.module which applies globally and affects other test files.

import { RepositoryManager } from '../services/repository-manager.js';
import { SessionManager } from '../services/session-manager.js';
import { SqliteSessionRepository } from '../repositories/index.js';
import { AgentManager } from '../services/agent-manager.js';
import { SqliteAgentRepository } from '../repositories/sqlite-agent-repository.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../database/connection.js';
import { JobQueue, type JobHandler } from '../jobs/job-queue.js';
import { registerJobHandlers } from '../jobs/handlers.js';
import { registerWorktreeDeleteJobHandler } from '../jobs/worktree-delete-job-handler.js';
import { WorkerOutputFileManager } from '../lib/worker-output-file.js';
import { SystemCapabilitiesService } from '../services/system-capabilities-service.js';
import { WorktreeService } from '../services/worktree-service.js';
import { getCurrentBranch } from '../lib/git.js';
import type { AppBindings } from '../app-context.js';
import { asAppContext, TEST_AUTH_USER, ensureTestAuthUser, mockOpen } from './test-utils.js';
import { SingleUserMode } from '../services/user-mode.js';
import { McpTokenRegistry } from '../mcp/mcp-auth.js';
import { serverConfig } from '../lib/server-config.js';
import { repositoryLookupFromSlug } from './utils/repository-lookup-mock.js';

// =============================================================================
// Test Setup
// =============================================================================

// Import counter for cache busting
let importCounter = 0;

// Mock PTY factory for SessionManager
const ptyFactory = createMockPtyFactory();

// Test repository path
const TEST_REPO_PATH = '/test/test-repo';

// Built-in Claude agent ID (matches agents/claude-code.ts)
const CLAUDE_CODE_AGENT_ID = 'claude-code-builtin';

// Helper to set up default git command responses
function setupDefaultGitMocks() {
  mockGit.listWorktrees.mockImplementation(() => Promise.resolve(`worktree ${TEST_REPO_PATH}
HEAD abc123
branch refs/heads/main
`));
  mockGit.removeWorktree.mockImplementation(() => Promise.resolve());
  mockGit.listLocalBranches.mockImplementation(() => Promise.resolve(['main', 'develop', 'feature-1']));
  mockGit.listRemoteBranches.mockImplementation(() => Promise.resolve(['origin/main', 'origin/develop']));
  mockGit.getDefaultBranch.mockImplementation(() => Promise.resolve('main'));
  mockGit.refreshDefaultBranch.mockImplementation(() => Promise.resolve('main'));
  mockGit.getRemoteUrl.mockImplementation(() => Promise.resolve('git@github.com:owner/test-repo.git'));
  mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('main'));
  mockGit.renameBranch.mockImplementation(() => Promise.resolve());
  mockGit.getOrgRepoFromPath.mockImplementation(() => Promise.resolve('owner/test-repo'));
  mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('owner/test-repo'));
  mockGit.fetchRemote.mockImplementation(() => Promise.resolve());
  mockGit.fetchAllRemote.mockImplementation(() => Promise.resolve());
  mockGit.getCommitsBehind.mockImplementation(() => Promise.resolve(0));
  mockGit.getCommitsAhead.mockImplementation(() => Promise.resolve(0));
  mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(true));
  mockGit.pullFastForward.mockImplementation(() => Promise.resolve(0));
}

// Mock broadcastToApp for capturing broadcast calls from route handlers
const mockBroadcastToApp = mock((_msg: Record<string, unknown>) => {});

/**
 * `JobQueue` has private fields, so a stub object literal cannot satisfy it
 * structurally. `Partial<JobQueue>` retains the same private brand, so this
 * single-step cast type-checks without bridging through `unknown`.
 */
function asJobQueue(stub: Partial<JobQueue>): JobQueue {
  return stub as JobQueue;
}

// Test JobQueue instance (created fresh for each test)
let testJobQueue: JobQueue | null = null;

// Test service instances (created fresh for each test)
let testSessionManager: SessionManager | null = null;
let testRepositoryManager: RepositoryManager | null = null;
let testAgentManager: AgentManager | null = null;
let testSystemCapabilities: SystemCapabilitiesService | null = null;

describe('API Routes Integration', () => {
  beforeEach(async () => {
    // Close any existing database connection and initialize fresh in-memory database
    await closeDatabase();
    await initializeDatabase(':memory:');

    // Seed the canonical test user so sessions created via the API can satisfy
    // the v19 FK constraint sessions.created_by -> users(id).
    await ensureTestAuthUser(getDatabase());

    // Set up mock system capabilities (avoids running the underlying `which` shell-out)
    testSystemCapabilities = createMockSystemCapabilities({ vscode: true });

    // Create a test JobQueue with the shared database connection
    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    // Setup memfs with config directory, mock git repo, and common test paths
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ...createMockGitRepoFiles(TEST_REPO_PATH),
      // Common test path used by session creation tests
      '/test/path/.keep': '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    // Reset PTY tracking
    ptyFactory.reset();

    // Reset process tracking
    resetProcessMock();

    // Reset git mocks
    mockGit.listWorktrees.mockReset();
    mockGit.removeWorktree.mockReset();
    mockGit.listLocalBranches.mockReset();
    mockGit.listRemoteBranches.mockReset();
    mockGit.getDefaultBranch.mockReset();
    mockGit.refreshDefaultBranch.mockReset();
    mockGit.getRemoteUrl.mockReset();
    mockGit.getCurrentBranch.mockReset();
    mockGit.renameBranch.mockReset();
    mockGit.getOrgRepoFromPath.mockReset();
    mockGit.deriveRepositorySlug.mockReset();
    mockGit.fetchRemote.mockReset();
    mockGit.fetchAllRemote.mockReset();
    mockGit.getCommitsBehind.mockReset();
    mockGit.getCommitsAhead.mockReset();
    mockGit.isWorkingDirectoryClean.mockReset();
    mockGit.pullFastForward.mockReset();
    mockOpen.mockClear();

    // Reset session metadata suggester mock
    mockSuggestSessionMetadata.mockReset();
    mockSuggestSessionMetadata.mockImplementation(async () => ({
      branch: 'suggested-branch',
      title: 'Suggested Title',
    }));

    // Reset github-pr-service mocks (default: no open PR, no PR URL)
    mockFindOpenPullRequest.mockReset();
    mockFindOpenPullRequest.mockImplementation(async () => null);
    mockFetchPullRequestUrl.mockReset();
    mockFetchPullRequestUrl.mockImplementation(async () => null);

    // Reset broadcastToApp mock
    mockBroadcastToApp.mockClear();

    // Setup default git command responses
    setupDefaultGitMocks();
  });

  afterEach(async () => {
    // Clean up test JobQueue
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }
    testSessionManager = null;
    testRepositoryManager = null;
    testAgentManager = null;
    testSystemCapabilities = null;
    // The worktree deletion / pull guards are module-level Sets: a test that
    // is aborted mid-request (e.g. a load timeout) never reaches its own
    // release, and the stranded path would answer 409 to every later test on
    // the same path. Reset them here, like resetGitMocks() resets the git mocks.
    const { _getDeletionsInProgress, _getPullsInProgress } = await import('../routes/worktrees.js');
    _getDeletionsInProgress().clear();
    _getPullsInProgress().clear();
    await closeDatabase();
    cleanupMemfs();
  });

  // Helper to create unique repo paths for each test to avoid singleton state conflicts
  function createUniqueRepoPath(): string {
    const uniqueId = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    return `/test/repo-${uniqueId}`;
  }

  // Helper to set up a git repo in memfs for testing
  function setupTestGitRepo(repoPath: string): void {
    const files = createMockGitRepoFiles(repoPath);
    for (const [path, content] of Object.entries(files)) {
      const dir = path.substring(0, path.lastIndexOf('/'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path, content);
    }
  }

  // Helper to create fresh app with real services
  async function createApp() {
    const suffix = `?v=${++importCounter}`;
    const { api } = await import(`../routes/api.js${suffix}`);
    const { onApiError } = await import(`../lib/error-handler.js${suffix}`);

    // Create managers with test JobQueue
    // This ensures cleanup operations have a valid jobQueue
    if (testJobQueue) {
      const sessionRepository = new SqliteSessionRepository(getDatabase());
      testAgentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
      testSessionManager = await SessionManager.create({
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        sessionRepository,
        jobQueue: testJobQueue,
        agentManager: testAgentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
        repositoryEnvLookup: {
          getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
          getWorktreeIndexNumber: async () => 0,
        },
      });
      testRepositoryManager = await RepositoryManager.create({ jobQueue: testJobQueue });
    }

    const app = new Hono<AppBindings>();
    // Inject AppContext constructed from locally created services
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({
        jobQueue: testJobQueue!,
        sessionManager: testSessionManager!,
        repositoryManager: testRepositoryManager!,
        systemCapabilities: testSystemCapabilities!,
        agentManager: testAgentManager!,
        worktreeService: new WorktreeService({ db: getDatabase() }),
        suggestSessionMetadata: mockSuggestSessionMetadata,
        broadcastToApp: mockBroadcastToApp,
        findOpenPullRequest: mockFindOpenPullRequest,
        fetchPullRequestUrl: mockFetchPullRequestUrl,
      }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
    return app;
  }

  // ==========================================================================
  // Basic API Tests
  // ==========================================================================

  describe('GET /api', () => {
    it('should return API info', async () => {
      const app = await createApp();
      const res = await app.request('/api');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body).toEqual({ message: 'Agent Console API' });
    });
  });

  describe('GET /api/config', () => {
    it('should return config with homeDir from authenticated user', async () => {
      const app = await createApp();
      const res = await app.request('/api/config');
      expect(res.status).toBe(200);

      const body = (await res.json()) as { homeDir: string; authMode: string; serverPort: number };
      // homeDir comes from the authenticated user, not the server process
      expect(body.homeDir).toBe('/home/testuser');
      // authMode reflects the server's AUTH_MODE config (default: 'none')
      expect(body.authMode).toBe('none');
      // serverPort is exposed so clients can compose absolute URLs
      // (e.g. MCP endpoint) without hard-coding a port.
      expect(typeof body.serverPort).toBe('number');
      expect(Number.isFinite(body.serverPort)).toBe(true);
      expect(body.serverPort).toBeGreaterThan(0);
    });

    it('reports sharedAccountsEnvVarIgnored based on AGENT_CONSOLE_SHARED_USERNAME (shared-accounts Release 2)', async () => {
      const app = await createApp();
      const originalSharedUsername = serverConfig.AGENT_CONSOLE_SHARED_USERNAME;

      try {
        (serverConfig as { AGENT_CONSOLE_SHARED_USERNAME: string | undefined }).AGENT_CONSOLE_SHARED_USERNAME =
          'legacy-shared-bot';
        const resSet = await app.request('/api/config');
        expect(resSet.status).toBe(200);
        const bodySet = (await resSet.json()) as { sharedAccountsEnvVarIgnored: boolean };
        expect(bodySet.sharedAccountsEnvVarIgnored).toBe(true);

        (serverConfig as { AGENT_CONSOLE_SHARED_USERNAME: string | undefined }).AGENT_CONSOLE_SHARED_USERNAME =
          undefined;
        const resUnset = await app.request('/api/config');
        expect(resUnset.status).toBe(200);
        const bodyUnset = (await resUnset.json()) as { sharedAccountsEnvVarIgnored: boolean };
        expect(bodyUnset.sharedAccountsEnvVarIgnored).toBe(false);
      } finally {
        (serverConfig as { AGENT_CONSOLE_SHARED_USERNAME: string | undefined }).AGENT_CONSOLE_SHARED_USERNAME =
          originalSharedUsername;
      }
    });
  });

  // ==========================================================================
  // Sessions API
  // ==========================================================================

  describe('Sessions API', () => {
    describe('POST /api/sessions', () => {
      it('should create a new quick session', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { session: Session };
        expect(body.session).toBeDefined();
        expect(body.session.type).toBe('quick');
        expect(body.session.locationPath).toBe('/test/path');
        // createSession creates both agent and git-diff workers
        expect(body.session.workers.length).toBe(2);
        expect(body.session.workers.some((w: Worker) => w.type === 'agent')).toBe(true);
        expect(body.session.workers.some((w: Worker) => w.type === 'git-diff')).toBe(true);

        // Verify PTY was spawned (only agent worker has PTY)
        expect(ptyFactory.instances.length).toBe(1);
      });

      it('should set createdBy to the authenticated user ID', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { session: Session };
        expect(body.session.createdBy).toBe(TEST_AUTH_USER.id);
      });

      it('should return 400 for non-existent locationPath', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/nonexistent/path/that/does/not/exist',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Path does not exist');
      });

      it('should create a new worktree session', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'worktree',
            locationPath: TEST_REPO_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'main',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { session: Session };
        expect(body.session.type).toBe('worktree');
        if (body.session.type === 'worktree') {
          expect(body.session.repositoryId).toBe('test-repo');
          expect(body.session.worktreeId).toBe('main');
        }
      });

      it('should persist session to storage', async () => {
        const app = await createApp();

        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Verify session was persisted by fetching it again
        const getRes = await app.request(`/api/sessions/${session.id}`);
        expect(getRes.status).toBe(200);
        const body = (await getRes.json()) as { session: Session };
        expect(body.session.locationPath).toBe('/test/path');
      });

      it('should return 400 for invalid JSON body', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: 'invalid json',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Invalid JSON body');
      });

      it('should return 400 for empty request body', async () => {
        const app = await createApp();

        const res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Invalid JSON body');
      });
    });

    describe('GET /api/sessions/:id', () => {
      it('should return session by id', async () => {
        const app = await createApp();

        // Create a session first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
          }),
        });
        const { session: created } = (await createRes.json()) as { session: Session };

        // Get the session
        const res = await app.request(`/api/sessions/${created.id}`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { session: Session };
        expect(body.session.id).toBe(created.id);
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();
        const res = await app.request('/api/sessions/non-existent');
        expect(res.status).toBe(404);
      });
    });

    describe('DELETE /api/sessions/:id', () => {
      it('should delete an existing session', async () => {
        const app = await createApp();

        // Create a session first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Delete it
        const deleteRes = await app.request(`/api/sessions/${session.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(200);

        const body = (await deleteRes.json()) as { success: boolean };
        expect(body.success).toBe(true);

        // Verify session is gone
        const getRes = await app.request(`/api/sessions/${session.id}`);
        expect(getRes.status).toBe(404);
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();
        const res = await app.request('/api/sessions/non-existent', {
          method: 'DELETE',
        });
        expect(res.status).toBe(404);
      });
    });

    describe('PATCH /api/sessions/:id', () => {
      it('should update session title', async () => {
        const app = await createApp();

        // Create a session first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Update title
        const patchRes = await app.request(`/api/sessions/${session.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'New Title' }),
        });
        expect(patchRes.status).toBe(200);

        const body = (await patchRes.json()) as { success: boolean; title: string };
        expect(body.success).toBe(true);
        expect(body.title).toBe('New Title');
      });

      it('should accept empty object (all fields optional)', async () => {
        const app = await createApp();

        // Create a session first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Update with empty body should succeed (title is optional)
        const patchRes = await app.request(`/api/sessions/${session.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        expect(patchRes.status).toBe(200);
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();

        const patchRes = await app.request('/api/sessions/non-existent', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'New Title' }),
        });
        expect(patchRes.status).toBe(404);
      });
    });
  });

  // ==========================================================================
  // Workers API
  // ==========================================================================

  describe('Workers API', () => {
    describe('GET /api/sessions/:sessionId/workers', () => {
      it('should return workers for a session', async () => {
        const app = await createApp();

        // Create a session with an agent
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Get workers
        const res = await app.request(`/api/sessions/${session.id}/workers`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { workers: Worker[] };
        expect(body.workers.length).toBe(2);
        expect(body.workers.some(w => w.type === 'agent')).toBe(true);
        expect(body.workers.some(w => w.type === 'git-diff')).toBe(true);
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();
        const res = await app.request('/api/sessions/non-existent/workers');
        expect(res.status).toBe(404);
      });
    });

    describe('GET /api/sessions/:sessionId/branches', () => {
      it('should return branches for a session', async () => {
        const app = await createApp();

        // Create a session first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Get branches
        const res = await app.request(`/api/sessions/${session.id}/branches`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { local: string[]; remote: string[]; defaultBranch: string | null };
        expect(body.local).toEqual(['main', 'develop', 'feature-1']);
        expect(body.remote).toEqual(['origin/main', 'origin/develop']);
        expect(body.defaultBranch).toBe('main');
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();
        const res = await app.request('/api/sessions/non-existent/branches');
        expect(res.status).toBe(404);
      });
    });

    describe('POST /api/sessions/:sessionId/workers', () => {
      it('should create a terminal worker', async () => {
        const app = await createApp();

        // Create a session with an agent first
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        // Create a terminal worker
        const res = await app.request(`/api/sessions/${session.id}/workers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'terminal', name: 'Shell' }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { worker: Worker };
        expect(body.worker.type).toBe('terminal');
        expect(body.worker.name).toBe('Shell');

        // Verify two PTYs spawned (agent + terminal)
        expect(ptyFactory.instances.length).toBe(2);
      });
    });

    describe('DELETE /api/sessions/:sessionId/workers/:workerId', () => {
      it('should delete a worker', async () => {
        const app = await createApp();

        // Create a session with an agent
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };
        const workerId = session.workers.find((w) => w.type === 'agent')!.id;

        // Delete the worker
        const res = await app.request(`/api/sessions/${session.id}/workers/${workerId}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);
      });
    });

    describe('POST /api/sessions/:sessionId/workers/:workerId/restart', () => {
      it('should restart an agent worker', async () => {
        const app = await createApp();

        // Create a session with an agent
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };
        const agentWorker = session.workers.find((w) => w.type === 'agent')!;

        // Restart the agent worker
        const res = await app.request(
          `/api/sessions/${session.id}/workers/${agentWorker.id}/restart`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ continueConversation: false }),
          }
        );
        expect(res.status).toBe(200);

        const body = (await res.json()) as { worker: Worker };
        expect(body.worker).toBeDefined();
        expect(body.worker.type).toBe('agent');
      });

      it('should return 404 for non-existent session', async () => {
        const app = await createApp();

        const res = await app.request(
          '/api/sessions/non-existent/workers/some-worker/restart',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }
        );
        expect(res.status).toBe(404);
      });

      it('should return 404 for non-existent worker', async () => {
        const app = await createApp();

        // Create a session
        const createRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        const { session } = (await createRes.json()) as { session: Session };

        const res = await app.request(
          `/api/sessions/${session.id}/workers/non-existent/restart`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }
        );
        expect(res.status).toBe(404);
      });
    });
  });

  // ==========================================================================
  // Repositories API
  // ==========================================================================

  describe('Repositories API', () => {
    describe('GET /api/repositories', () => {
      it('should return empty repositories array initially', async () => {
        const app = await createApp();
        const res = await app.request('/api/repositories');
        expect(res.status).toBe(200);

        const body = (await res.json()) as { repositories: Repository[] };
        expect(body.repositories).toBeInstanceOf(Array);
        expect(body.repositories.length).toBe(0);
      });

      it('should include remoteUrl when repository has a git remote', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);

        const res = await app.request('/api/repositories');
        const body = (await res.json()) as { repositories: Repository[] };
        const repo = body.repositories.find((item) => item.path === repoPath);
        expect(repo?.remoteUrl).toBe('git@github.com:owner/test-repo.git');
      });
    });

    describe('GET /api/repositories/:id', () => {
      it('should return the repository for a valid ID', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);

        const { repository: created } = (await createRes.json()) as { repository: Repository };

        const res = await app.request(`/api/repositories/${created.id}`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { repository: Repository };
        expect(body.repository).toBeDefined();
        expect(body.repository.id).toBe(created.id);
        expect(body.repository.path).toBe(repoPath);
        expect(body.repository.remoteUrl).toBe('git@github.com:owner/test-repo.git');
      });

      it('should return 404 for unknown ID', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/nonexistent-id');
        expect(res.status).toBe(404);
      });
    });

    describe('POST /api/repositories', () => {
      it('should register a repository', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const res = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { repository: Repository };
        expect(body.repository).toBeDefined();
        expect(body.repository.path).toBe(repoPath);
        // Repository name is extracted from directory name
        expect(body.repository.name).toMatch(/^repo-/);
      });

      it('should return 400 when path is missing', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 for non-git directory', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: TEST_CONFIG_DIR }),
        });
        expect(res.status).toBe(400);
      });
    });

    describe('GET /api/repositories/:id/github', () => {
      it('should redirect to GitHub repository URL', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);
        const createBody = (await createRes.json()) as { repository: Repository };

        const res = await app.request(`/api/repositories/${createBody.repository.id}/github`);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('https://github.com/owner/test-repo');
      });

      it('should return 400 when repository has no git remote', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);
        const createBody = (await createRes.json()) as { repository: Repository };

        mockGit.getRemoteUrl.mockImplementationOnce(() => Promise.resolve(null));

        const res = await app.request(`/api/repositories/${createBody.repository.id}/github`);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Repository does not have a git remote');
      });

      it('should return 400 when repository remote is not GitHub', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);
        const createBody = (await createRes.json()) as { repository: Repository };

        mockGit.getRemoteUrl.mockImplementationOnce(() =>
          Promise.resolve('git@bitbucket.org:owner/test-repo.git')
        );

        const res = await app.request(`/api/repositories/${createBody.repository.id}/github`);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Repository remote is not GitHub');
      });

      it('should return 400 when GitHub remote cannot be parsed', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);
        const createBody = (await createRes.json()) as { repository: Repository };

        mockGit.getRemoteUrl.mockImplementationOnce(() =>
          Promise.resolve('https://github.com/owner')
        );

        const res = await app.request(`/api/repositories/${createBody.repository.id}/github`);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe('Failed to parse GitHub repository from remote');
      });
    });

    describe('DELETE /api/repositories/:id', () => {
      it('should unregister a repository', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register first
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });

        expect(createRes.status).toBe(201);
        const createBody = (await createRes.json()) as { repository: Repository };
        expect(createBody.repository).toBeDefined();

        // Unregister
        const res = await app.request(`/api/repositories/${createBody.repository.id}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();
        const res = await app.request('/api/repositories/non-existent', {
          method: 'DELETE',
        });
        expect(res.status).toBe(404);
      });
    });

    describe('PATCH /api/repositories/:id', () => {
      it('should update repository setupCommand successfully', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register repository first
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);
        const { repository: created } = (await createRes.json()) as { repository: Repository };

        // Verify initially no setupCommand
        expect(created.setupCommand).toBeUndefined();

        // Update setupCommand
        const patchRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: 'npm install && npm run build' }),
        });
        expect(patchRes.status).toBe(200);

        const { repository: updated } = (await patchRes.json()) as { repository: Repository };
        expect(updated.setupCommand).toBe('npm install && npm run build');
        expect(updated.id).toBe(created.id);
        expect(updated.path).toBe(created.path);
      });

      it('should clear setupCommand with empty string', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register repository
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);
        const { repository: created } = (await createRes.json()) as { repository: Repository };

        // Set setupCommand first
        const setRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: 'npm install' }),
        });
        expect(setRes.status).toBe(200);
        const { repository: withSetup } = (await setRes.json()) as { repository: Repository };
        expect(withSetup.setupCommand).toBe('npm install');

        // Clear setupCommand with empty string
        const clearRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: '' }),
        });
        expect(clearRes.status).toBe(200);

        const { repository: cleared } = (await clearRes.json()) as { repository: Repository };
        expect(cleared.setupCommand).toBeNull();
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent-id', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: 'npm install' }),
        });
        expect(res.status).toBe(404);
      });

      it('should accept setupCommand with template variables', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register repository
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);
        const { repository: created } = (await createRes.json()) as { repository: Repository };

        // Set setupCommand with template variables
        const commandWithTemplates = 'export PORT={{WORKTREE_NUM + 3000}} && npm start';
        const patchRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: commandWithTemplates }),
        });
        expect(patchRes.status).toBe(200);

        const { repository: updated } = (await patchRes.json()) as { repository: Repository };
        expect(updated.setupCommand).toBe(commandWithTemplates);
      });

      it('should return 400 for invalid request body', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register repository
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);
        const { repository: created } = (await createRes.json()) as { repository: Repository };

        // Try to update with invalid body (wrong type for setupCommand)
        const patchRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: 12345 }), // number instead of string
        });
        expect(patchRes.status).toBe(400);
      });

      it('should preserve remoteUrl in response', async () => {
        const app = await createApp();
        const repoPath = createUniqueRepoPath();
        setupTestGitRepo(repoPath);

        // Register repository
        const createRes = await app.request('/api/repositories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoPath }),
        });
        expect(createRes.status).toBe(201);
        const { repository: created } = (await createRes.json()) as { repository: Repository };
        expect(created.remoteUrl).toBe('git@github.com:owner/test-repo.git');

        // Update setupCommand
        const patchRes = await app.request(`/api/repositories/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupCommand: 'npm install' }),
        });
        expect(patchRes.status).toBe(200);

        const { repository: updated } = (await patchRes.json()) as { repository: Repository };
        // remoteUrl should still be included
        expect(updated.remoteUrl).toBe('git@github.com:owner/test-repo.git');
      });
    });
  });

  // ==========================================================================
  // Worktrees API
  // ==========================================================================

  describe('Worktrees API', () => {
    // Helper to register a test repo and return it
    async function registerTestRepo(app: Hono<AppBindings>): Promise<{ repo: Repository; repoPath: string }> {
      const repoPath = createUniqueRepoPath();
      setupTestGitRepo(repoPath);

      const res = await app.request('/api/repositories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repoPath }),
      });

      if (res.status !== 201) {
        throw new Error(`Failed to register repository: ${res.status}`);
      }

      const body = (await res.json()) as { repository: Repository };
      return { repo: body.repository, repoPath };
    }

    describe('GET /api/repositories/:id/worktrees', () => {
      it('should return worktrees for repository', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Mock worktree list for this specific repo path using git module mocks
        mockGit.listWorktrees.mockImplementation(() => Promise.resolve(
          `worktree ${repoPath}\nHEAD abc123\nbranch refs/heads/main\n\n`
        ));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { worktrees: Worktree[] };
        expect(body.worktrees).toBeInstanceOf(Array);
        expect(body.worktrees.length).toBeGreaterThan(0);
        expect(body.worktrees[0].branch).toBe('main');
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();
        const res = await app.request('/api/repositories/non-existent/worktrees');
        expect(res.status).toBe(404);
      });
    });

    describe('GET /api/repositories/:id/branches', () => {
      it('should return branches for repository', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/branches`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { local: string[]; remote: string[]; defaultBranch: string };
        expect(body.local).toContain('main');
        expect(body.remote).toContain('origin/main');
        expect(body.defaultBranch).toBe('main');
      });
    });

    describe('POST /api/repositories/:id/refresh-default-branch', () => {
      it('should refresh and return the default branch', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock refreshDefaultBranch to return 'develop' (simulating remote changed)
        mockGit.refreshDefaultBranch.mockImplementationOnce(() => Promise.resolve('develop'));

        const res = await app.request(`/api/repositories/${repo.id}/refresh-default-branch`, {
          method: 'POST',
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { defaultBranch: string };
        expect(body.defaultBranch).toBe('develop');
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/refresh-default-branch', {
          method: 'POST',
        });
        expect(res.status).toBe(404);
      });

      it('should return 400 when git command fails', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock refreshDefaultBranch to reject with GitError (simulating network error)
        mockGit.refreshDefaultBranch.mockImplementationOnce(() =>
          Promise.reject(new GitError('git remote set-head failed: network error', 128, 'fatal: unable to access'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/refresh-default-branch`, {
          method: 'POST',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Failed to refresh default branch');
      });
    });

    describe('GET /api/repositories/:id/branches/:branch/remote-status', () => {
      it('should return behind and ahead counts', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock the git functions to return specific values
        mockGit.fetchRemote.mockImplementation(() => Promise.resolve());
        mockGit.getCommitsBehind.mockImplementation(() => Promise.resolve(3));
        mockGit.getCommitsAhead.mockImplementation(() => Promise.resolve(2));

        const res = await app.request(`/api/repositories/${repo.id}/branches/main/remote-status`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { behind: number; ahead: number };
        expect(body.behind).toBe(3);
        expect(body.ahead).toBe(2);

        // Verify fetchRemote was called with correct branch + the
        // authenticated username (Issue #912: multi-user SSH elevation).
        expect(mockGit.fetchRemote).toHaveBeenCalledWith('main', repo.path, TEST_AUTH_USER.username);
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/branches/main/remote-status');
        expect(res.status).toBe(404);
      });

      it('should return 400 when git operation fails', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock fetchRemote to throw GitError
        mockGit.fetchRemote.mockImplementation(() =>
          Promise.reject(new GitError('git fetch failed: network error', 128, 'fatal: unable to access'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/branches/main/remote-status`);
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Failed to get remote status');
      });

      it('should return 400 when getCommitsBehind fails with GitError', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // fetchRemote succeeds but getCommitsBehind fails
        mockGit.fetchRemote.mockImplementation(() => Promise.resolve());
        mockGit.getCommitsBehind.mockImplementation(() =>
          Promise.reject(new GitError('branch not found', 128, 'fatal: unknown revision'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/branches/feature/remote-status`);
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Failed to get remote status');
      });

      it('should handle branch names with special characters', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        mockGit.fetchRemote.mockImplementation(() => Promise.resolve());
        mockGit.getCommitsBehind.mockImplementation(() => Promise.resolve(1));
        mockGit.getCommitsAhead.mockImplementation(() => Promise.resolve(0));

        // URL encode the branch name with slash
        const res = await app.request(`/api/repositories/${repo.id}/branches/feature%2Fmy-feature/remote-status`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { behind: number; ahead: number };
        expect(body.behind).toBe(1);
        expect(body.ahead).toBe(0);
      });
    });

    describe('POST /api/repositories/:id/fetch', () => {
      it('should fetch all remote branches successfully', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        mockGit.fetchAllRemote.mockImplementation(() => Promise.resolve());

        const res = await app.request(`/api/repositories/${repo.id}/fetch`, {
          method: 'POST',
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);

        // Verify fetchAllRemote was called with the correct path + the
        // authenticated username (Issue #912: multi-user SSH elevation).
        expect(mockGit.fetchAllRemote).toHaveBeenCalledWith(repo.path, TEST_AUTH_USER.username);
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/fetch', {
          method: 'POST',
        });
        expect(res.status).toBe(404);
      });

      it('should return 400 when git operation fails', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock fetchAllRemote to throw GitError
        mockGit.fetchAllRemote.mockImplementation(() =>
          Promise.reject(new GitError('git fetch failed: network error', 128, 'fatal: unable to access'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/fetch`, {
          method: 'POST',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Failed to fetch remote');
      });

      it('should rethrow non-GitError exceptions', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock fetchAllRemote to throw a generic error (not GitError)
        mockGit.fetchAllRemote.mockImplementation(() =>
          Promise.reject(new Error('unexpected internal error'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/fetch`, {
          method: 'POST',
        });
        // Generic errors should result in 500
        expect(res.status).toBe(500);
      });
    });

    describe('POST /api/repositories/:id/worktrees', () => {
      // Helper to generate unique task IDs
      const generateTaskId = () => `task-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      it('should accept worktree creation request with custom branch mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'test-feature',
          }),
        });

        // API returns 202 Accepted for async processing
        expect(res.status).toBe(202);

        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should return 400 for invalid mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: generateTaskId(), mode: 'invalid' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when taskId is missing', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'custom', branch: 'test' }),
        });
        expect(res.status).toBe(400);

        // Validation fails because taskId is required in all union members
        // The exact error message depends on Valibot's union validation
        const body = (await res.json()) as { error: string };
        expect(body.error).toBeDefined();
      });

      it('should return 400 when prompt mode lacks initialPrompt', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: generateTaskId(), mode: 'prompt' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when prompt mode has empty initialPrompt', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: generateTaskId(), mode: 'prompt', initialPrompt: '   ' }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Initial prompt is required for prompt mode');
      });

      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/worktrees', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: generateTaskId(), mode: 'custom', branch: 'test' }),
        });
        expect(res.status).toBe(404);
      });

      it('should accept worktree creation with useRemote false in custom mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'feature-test',
            baseBranch: 'develop',
            useRemote: false,
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation with useRemote true in custom mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'feature-test',
            baseBranch: 'develop',
            useRemote: true,
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation without useRemote in custom mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'feature-test',
            baseBranch: 'main',
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation with existing mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'existing',
            branch: 'existing-branch',
            // `useRemote` is intentionally omitted: it is not part of the
            // existing-mode schema, which is now a strictObject and rejects
            // unknown keys.
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation with useRemote true in prompt mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'prompt',
            initialPrompt: 'Add new feature X',
            baseBranch: 'main',
            useRemote: true,
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation with useRemote false in prompt mode', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'prompt',
            initialPrompt: 'Add new feature Y',
            baseBranch: 'develop',
            useRemote: false,
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should accept worktree creation even when fetch will fail (async processing handles it)', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Mock fetchRemote to fail - but this happens during async processing
        mockGit.fetchRemote.mockImplementation(() =>
          Promise.reject(new GitError('network error', 128, 'fatal: unable to access'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'feature-test',
            baseBranch: 'main',
            useRemote: true,
          }),
        });

        // API immediately returns 202 - fetch failure is handled in background
        expect(res.status).toBe(202);
        const body = await res.json() as { accepted: boolean };
        expect(body.accepted).toBe(true);
      });

      it('should return 400 when agent does not exist', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: generateTaskId(),
            mode: 'custom',
            branch: 'test-feature',
            agentId: 'non-existent-agent',
          }),
        });

        // Agent validation happens synchronously before accepting
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Agent not found');
      });
    });

    describe('DELETE /api/repositories/:id/worktrees/*', () => {
      // Issue #2356: `hookCallerContextFromOriginSession` (used by the
      // cleanup hook's caller-command-execution context) resolves the Bash
      // permission / sandbox policy via `resolveEmbeddedAgentSandboxConfig`,
      // which ALWAYS resolves `username`'s home directory via the real
      // `lookupOsUser` -- unconditionally, not just on the elevated branch
      // (see that function's own doc comment). This file's `SingleUserMode`
      // fixture uses the literal `'testuser'`, which is not a real OS
      // account, so the real lookup would reject every cleanup-command test
      // below with an "unresolved" Bash policy. Stub it to resolve
      // successfully, matching the fixture's synthetic identity.
      let lookupOsUserSpy: ReturnType<typeof spyOn>;

      beforeEach(() => {
        lookupOsUserSpy = spyOn(osUserLookup, 'lookupOsUser').mockImplementation(
          async () => ({ uid: 0, homeDir: '/home/testuser' }),
        );
      });

      afterEach(() => {
        lookupOsUserSpy.mockRestore();
      });

      // DELIBERATELY ORDER-DEPENDENT PAIR (bun runs a file's tests in order):
      // the first test strands a path in the deletion guard exactly as an
      // aborted request would; the second proves the afterEach reset cleared
      // it. Measured: removing the guard clears from the top-level afterEach
      // makes the second test fail on the size assertion and on the 409.
      it('leaves the deletion and pull guards populated on purpose (setup for the next test)', async () => {
        const { _getDeletionsInProgress, _getPullsInProgress } = await import('../routes/worktrees.js');
        _getDeletionsInProgress().add(`${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/wt-001-abcd`);
        _getPullsInProgress().add(`${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/wt-001-abcd`);
        expect(_getDeletionsInProgress().size).toBe(1);
        expect(_getPullsInProgress().size).toBe(1);
      });

      it('the harness resets module-level guards between tests, so an aborted deletion cannot cascade', async () => {
        const { _getDeletionsInProgress, _getPullsInProgress } = await import('../routes/worktrees.js');
        expect(_getDeletionsInProgress().size).toBe(0);
        expect(_getPullsInProgress().size).toBe(0);

        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodeURIComponent(worktreePath)}?force=true`,
          { method: 'DELETE' },
        );
        expect(res.status).not.toBe(409);
      });

      it('should return 400 when repository is unregistered AND worktreePath is outside managed dir (orphan path, refs #815)', async () => {
        // Refs #815. The previous "404 not-found" contract for an unknown
        // repoId was the giving-up-partway pattern: the deletion service
        // now routes into git-less orphan cleanup when the repo row is
        // missing from the in-memory registry. The security boundary
        // check still applies — a worktreePath outside getRepositoriesDir()
        // returns a validation error (HTTP 400 on the sync path).
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/worktrees/%2Fsome%2Fpath', {
          method: 'DELETE',
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('outside managed directory');
      });

      it('should return 400 when worktree path is invalid for repository', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Request with a path that doesn't belong to this repository's worktrees
        // (path is outside the managed repositories directory)
        const res = await app.request(`/api/repositories/${repo.id}/worktrees/%2Fother%2Fpath`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        // Path validation catches this as "outside managed directory" before checking if it's a worktree
        expect(body.error).toContain('outside managed directory');
      });

      it('should return 409 when deletion is already in progress for the same worktree', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // The worktree path must be within the managed repositories directory
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/feature-1`;

        // Insert worktree record so validateWorktreePath passes
        const db = getDatabase();
        await db.insertInto('worktrees').values({
          id: 'wt-concurrent-test',
          repository_id: repo.id,
          path: worktreePath,
          index_number: 1,
        }).execute();

        // Pre-populate the deletion guard to simulate an in-progress deletion
        const { _getDeletionsInProgress } = await import('../routes/worktrees.js');
        const deletionsInProgress = _getDeletionsInProgress();
        deletionsInProgress.add(worktreePath);

        try {
          const encodedPath = encodeURIComponent(worktreePath);

          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}`,
            { method: 'DELETE' }
          );

          expect(res.status).toBe(409);
          const body = (await res.json()) as { error: string };
          expect(body.error).toBe('Deletion already in progress');
        } finally {
          deletionsInProgress.clear();
        }
      });

      it('should return 409 when pull is in progress for the worktree', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // The worktree path must be within the managed repositories directory
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/feature-1`;

        // Pre-populate the pull guard to simulate an in-progress pull
        const { _getPullsInProgress } = await import('../routes/worktrees.js');
        const pullsInProgress = _getPullsInProgress();
        pullsInProgress.add(worktreePath);

        try {
          const encodedPath = encodeURIComponent(worktreePath);

          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}`,
            { method: 'DELETE' }
          );

          expect(res.status).toBe(409);
          const body = (await res.json()) as { error: string };
          expect(body.error).toBe('Pull is in progress for this worktree');
        } finally {
          pullsInProgress.clear();
        }
      });

      // Helper to set up a deletable worktree for cleanup command tests
      async function setupWorktreeForDeletion(
        repo: Repository,
        repoPath: string,
      ): Promise<{ worktreePath: string }> {
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/wt-001-abcd`;

        // Insert worktree record directly into database so isWorktreeOf returns true
        const db = getDatabase();
        await db.insertInto('worktrees').values({
          id: 'wt-test-delete',
          repository_id: repo.id,
          path: worktreePath,
          index_number: 1,
        }).execute();

        // Mock listWorktrees to return the worktree with its index and branch
        mockGit.listWorktrees.mockImplementation(() =>
          Promise.resolve(
            `worktree ${repoPath}\nHEAD abc123\nbranch refs/heads/main\n\n` +
            `worktree ${worktreePath}\nHEAD def456\nbranch refs/heads/feature-1\n\n`
          )
        );

        return { worktreePath };
      }

      /**
       * Fetch the enqueued `worktree:delete` job's payload by id and run it
       * through the REAL `registerWorktreeDeleteJobHandler` handler (not a
       * re-implementation) -- same harness shape as
       * `jobs/__tests__/handlers.test.ts` and
       * `routes/__tests__/worktrees.test.ts`. `testJobQueue` is never
       * `.start()`ed in this file's `beforeEach`, so the enqueued job stays
       * `pending` until driven explicitly here -- deterministic, no timer
       * race (Issue #1327).
       *
       * Selects by `jobId` (rather than `getJobs({type}).jobs[0]`, ordered by
       * `created_at desc`) because `testJobQueue` is shared across tests in
       * this file and can accumulate rows with the same millisecond
       * timestamp -- picking by insertion order can silently grab the wrong
       * job.
       */
      async function driveEnqueuedWorktreeDeleteJob(jobId: string): Promise<void> {
        const job = await testJobQueue!.getJob(jobId);
        expect(job).not.toBeNull();
        const payload = JSON.parse(job!.payload) as WorktreeDeletePayload;

        const handlers = new Map<string, JobHandler<unknown>>();
        const fakeQueue = asJobQueue({
          registerHandler: <T>(type: string, handler: JobHandler<T>) => {
            handlers.set(type, handler as JobHandler<unknown>);
          },
        });

        registerWorktreeDeleteJobHandler(fakeQueue, {
          deletionDeps: {
            worktreeService: new WorktreeService({ db: getDatabase() }),
            sessionManager: testSessionManager!,
            repositoryManager: testRepositoryManager!,
            findOpenPullRequest: mockFindOpenPullRequest,
            getCurrentBranch,
          },
          broadcastToApp: mockBroadcastToApp,
        });

        const handler = handlers.get('worktree:delete')!;
        // Mirror the real JobQueue's `processJob`: a handler throw (failure
        // path) is caught and turned into a stalled job with `last_error`
        // set, not an unhandled rejection. Tests assert on the broadcast,
        // not on this promise's rejection.
        try {
          await handler(payload);
        } catch {
          // Expected on the failure path -- see comment above.
        }
      }

      it('should delete worktree without cleanupCommandResult when no cleanup command is configured', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
          { method: 'DELETE' }
        );

        expect(res.status).toBe(200);
        const body = (await res.json()) as { success: boolean; cleanupCommandResult?: HookCommandResult };
        expect(body.success).toBe(true);
        expect(body.cleanupCommandResult).toBeUndefined();
      });

      it('should include cleanupCommandResult when cleanup command succeeds', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Configure cleanup command on the repository
        const patchRes = await app.request(`/api/repositories/${repo.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cleanupCommand: 'docker compose down' }),
        });
        expect(patchRes.status).toBe(200);

        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Install Bun.spawn mock for the cleanup command
        setMockBunSpawnResult('containers stopped', 0);
        installBunSpawnMock();

        try {
          const encodedPath = encodeURIComponent(worktreePath);
          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
            { method: 'DELETE' }
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as { success: boolean; cleanupCommandResult?: HookCommandResult };
          expect(body.success).toBe(true);
          expect(body.cleanupCommandResult).toBeDefined();
          expect(body.cleanupCommandResult!.success).toBe(true);
          expect(body.cleanupCommandResult!.output).toBe('containers stopped');

          // Verify the command was executed with correct arguments
          expect(bunSpawnCalls.length).toBe(1);
          expect(bunSpawnCalls[0].args[2]).toBe('docker compose down');
        } finally {
          restoreBunSpawn();
        }
      });

      it('should still delete worktree when cleanup command fails', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Configure cleanup command on the repository
        const patchRes = await app.request(`/api/repositories/${repo.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cleanupCommand: 'docker compose down' }),
        });
        expect(patchRes.status).toBe(200);

        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Install Bun.spawn mock that returns failure
        setMockBunSpawnResult('', 1, 'docker: command not found');
        installBunSpawnMock();

        try {
          const encodedPath = encodeURIComponent(worktreePath);
          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
            { method: 'DELETE' }
          );

          // Deletion should still succeed even though cleanup command failed
          expect(res.status).toBe(200);
          const body = (await res.json()) as { success: boolean; cleanupCommandResult?: HookCommandResult };
          expect(body.success).toBe(true);
          expect(body.cleanupCommandResult).toBeDefined();
          expect(body.cleanupCommandResult!.success).toBe(false);
          expect(body.cleanupCommandResult!.error).toBe('docker: command not found');
        } finally {
          restoreBunSpawn();
        }
      });

      it('should execute cleanup command in async deletion path (?async=true)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Configure cleanup command on the repository
        const patchRes = await app.request(`/api/repositories/${repo.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cleanupCommand: 'docker compose down' }),
        });
        expect(patchRes.status).toBe(200);

        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Install Bun.spawn mock for the cleanup command
        setMockBunSpawnResult('containers stopped', 0);
        installBunSpawnMock();

        try {
          const encodedPath = encodeURIComponent(worktreePath);
          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
            { method: 'DELETE' }
          );

          // Async path returns 202 Accepted immediately with a server-generated jobId
          expect(res.status).toBe(202);
          const body = (await res.json()) as { accepted: boolean; jobId: string };
          expect(body.accepted).toBe(true);
          expect(typeof body.jobId).toBe('string');

          // Drive the enqueued job deterministically (no background timer).
          await driveEnqueuedWorktreeDeleteJob(body.jobId);

          // Verify the cleanup command was executed via Bun.spawn
          expect(bunSpawnCalls.length).toBe(1);
          expect(bunSpawnCalls[0].args[2]).toBe('docker compose down');

          // Exactly one broadcast is emitted per task, even when no sessions exist.
          const broadcastSpy = mockBroadcastToApp;
          const completedCalls = broadcastSpy.mock.calls.filter(
            (call: unknown[]) => (call[0] as { type: string }).type === 'worktree-deletion-completed'
          );
          expect(completedCalls.length).toBe(1);
          expect((completedCalls[0][0] as { sessionIds: string[] }).sessionIds).toEqual([]);
        } finally {
          restoreBunSpawn();
        }
      });

      it('should kill workers before removing worktree, then delete session (sync path)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create a session associated with the worktree path
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Track 3-step operation order
        const operationOrder: string[] = [];

        const originalKillWorkers = testSessionManager!.killSessionWorkers.bind(testSessionManager!);
        spyOn(testSessionManager!, 'killSessionWorkers').mockImplementation(async (id: string) => {
          operationOrder.push('killSessionWorkers');
          await originalKillWorkers(id);
        });

        mockGit.removeWorktree.mockImplementation(async () => {
          operationOrder.push('removeWorktree');
        });

        const originalForceDelete = testSessionManager!.forceDeleteSessionAsDeletionLockHolder.bind(testSessionManager!);
        spyOn(testSessionManager!, 'forceDeleteSessionAsDeletionLockHolder').mockImplementation(async (id: string) => {
          operationOrder.push('deleteSession');
          return originalForceDelete(id);
        });

        // Delete worktree via sync path (no taskId)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
          { method: 'DELETE' }
        );
        expect(res.status).toBe(200);

        // Verify exact 3-step order: killSessionWorkers -> removeWorktree -> deleteSession
        expect(operationOrder).toEqual(['killSessionWorkers', 'removeWorktree', 'deleteSession']);
      });

      it('should kill workers before removing worktree, then delete session (async path)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create a session associated with the worktree path
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Track 3-step operation order
        const operationOrder: string[] = [];

        const originalKillWorkers = testSessionManager!.killSessionWorkers.bind(testSessionManager!);
        spyOn(testSessionManager!, 'killSessionWorkers').mockImplementation(async (id: string) => {
          operationOrder.push('killSessionWorkers');
          await originalKillWorkers(id);
        });

        mockGit.removeWorktree.mockImplementation(async () => {
          operationOrder.push('removeWorktree');
        });

        const originalForceDelete = testSessionManager!.forceDeleteSessionAsDeletionLockHolder.bind(testSessionManager!);
        spyOn(testSessionManager!, 'forceDeleteSessionAsDeletionLockHolder').mockImplementation(async (id: string) => {
          operationOrder.push('deleteSession');
          return originalForceDelete(id);
        });

        // Delete worktree via async path (?async=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
          { method: 'DELETE' }
        );
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        // Verify exact 3-step order: killSessionWorkers -> removeWorktree -> deleteSession
        expect(operationOrder).toEqual(['killSessionWorkers', 'removeWorktree', 'deleteSession']);
      });

      it('should preserve session when worktree removal fails (sync path)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create a session associated with the worktree path
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Spy on killSessionWorkers to verify it was called
        const originalKillWorkers = testSessionManager!.killSessionWorkers.bind(testSessionManager!);
        const killSpy = spyOn(testSessionManager!, 'killSessionWorkers').mockImplementation(async (id: string) => {
          await originalKillWorkers(id);
        });

        // Make removeWorktree fail with a GitError
        mockGit.removeWorktree.mockRejectedValue(
          new GitError('worktree has uncommitted changes', 1, 'worktree has uncommitted changes')
        );

        // Spy on the deletion to verify it is NOT called
        const deleteSpy = spyOn(testSessionManager!, 'forceDeleteSessionAsDeletionLockHolder');

        // Delete worktree via sync path (force=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
          { method: 'DELETE' }
        );

        // Sync path throws ValidationError -> HTTP 400
        expect(res.status).toBe(400);

        // Workers were killed (to release directory handles)
        expect(killSpy).toHaveBeenCalled();

        // Session was NOT deleted (preserved for retry)
        expect(deleteSpy).not.toHaveBeenCalled();

        // Session still exists
        const sessions = testSessionManager!.getAllSessions();
        const sessionStillExists = sessions.some(s => s.locationPath === worktreePath);
        expect(sessionStillExists).toBe(true);
      });

      it('should preserve session when worktree removal fails (async path)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create a session associated with the worktree path
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Spy on killSessionWorkers to verify it was called
        const originalKillWorkers = testSessionManager!.killSessionWorkers.bind(testSessionManager!);
        const killSpy = spyOn(testSessionManager!, 'killSessionWorkers').mockImplementation(async (id: string) => {
          await originalKillWorkers(id);
        });

        // Make removeWorktree fail with a GitError
        mockGit.removeWorktree.mockRejectedValue(
          new GitError('worktree has uncommitted changes', 1, 'worktree has uncommitted changes')
        );

        // Spy on the deletion to verify it is NOT called
        const deleteSpy = spyOn(testSessionManager!, 'forceDeleteSessionAsDeletionLockHolder');

        // Delete worktree via async path (?async=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
          { method: 'DELETE' }
        );

        // Async path returns 202 immediately with a server-generated jobId
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        // Workers were killed (to release directory handles)
        expect(killSpy).toHaveBeenCalled();

        // Session was NOT deleted (preserved for retry)
        expect(deleteSpy).not.toHaveBeenCalled();

        // broadcastToApp was called exactly once with worktree-deletion-failed
        const broadcastSpy = mockBroadcastToApp;
        const failedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-failed' && message.taskId === jobId;
          }
        );
        expect(failedCalls.length).toBe(1);
        const failedPayload = failedCalls[0][0] as { sessionIds: string[] };
        expect(Array.isArray(failedPayload.sessionIds)).toBe(true);

        // Session still exists
        const sessions = testSessionManager!.getAllSessions();
        const sessionStillExists = sessions.some(s => s.locationPath === worktreePath);
        expect(sessionStillExists).toBe(true);
      });

      // Explicit timeout, on this test only. It does the most work in the file:
      // createApp(), two real POST /api/sessions (full SessionManager creation
      // each), then the async DELETE and a driven deletion job. Measured at
      // 1.6-2.0 s on a host at load average ~5.5 (not idle: other suites were
      // running), against bun's 5 s default, which a host at load ~7 crossed.
      // 15 s is a load margin, not a fix for slowness; a real hang is still
      // caught at 15 s, and the per-test guard reset bounds any timeout to one
      // failure.
      it('should broadcast worktree-deletion-completed exactly once with all deleted session ids', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create TWO sessions with the same locationPath
        const sessionRes1 = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes1.status).toBe(201);
        const { session: session1 } = (await sessionRes1.json()) as { session: Session };

        const sessionRes2 = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes2.status).toBe(201);
        const { session: session2 } = (await sessionRes2.json()) as { session: Session };

        // Delete worktree via async path (?async=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
          { method: 'DELETE' }
        );
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        // Verify broadcastToApp was called exactly once with worktree-deletion-completed,
        // and the payload contains ALL deleted session IDs.
        const broadcastSpy = mockBroadcastToApp;
        const completedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-completed' && message.taskId === jobId;
          }
        );
        expect(completedCalls.length).toBe(1);

        const broadcastSessionIds = (completedCalls[0][0] as { sessionIds: string[] }).sessionIds;
        expect(broadcastSessionIds).toContain(session1.id);
        expect(broadcastSessionIds).toContain(session2.id);
        expect(broadcastSessionIds.length).toBe(2);
      }, 15_000);

      it('should broadcast worktree-deletion-completed with empty sessionIds when no sessions exist for deleted worktree', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Do NOT create any sessions for this worktree path

        // Delete worktree via async path (?async=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
          { method: 'DELETE' }
        );
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        // Verify broadcastToApp WAS called exactly once with worktree-deletion-completed
        // and sessionIds is an empty array (one-broadcast-per-task contract).
        const broadcastSpy = mockBroadcastToApp;
        const completedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-completed' && message.taskId === jobId;
          }
        );
        expect(completedCalls.length).toBe(1);
        expect((completedCalls[0][0] as { sessionIds: string[] }).sessionIds).toEqual([]);
      });

      it('should broadcast worktree-deletion-failed exactly once with all session ids when deletion fails', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // Create worktree directory in memfs so session creation succeeds
        fs.mkdirSync(worktreePath, { recursive: true });

        // Create TWO sessions with the same locationPath
        const sessionRes1 = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes1.status).toBe(201);
        const { session: session1 } = (await sessionRes1.json()) as { session: Session };

        const sessionRes2 = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: worktreePath,
            agentId: CLAUDE_CODE_AGENT_ID,
          }),
        });
        expect(sessionRes2.status).toBe(201);
        const { session: session2 } = (await sessionRes2.json()) as { session: Session };

        // Make removeWorktree fail with a GitError
        mockGit.removeWorktree.mockRejectedValue(
          new GitError('worktree has uncommitted changes', 1, 'worktree has uncommitted changes')
        );

        // Delete worktree via async path (?async=true)
        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true&force=true`,
          { method: 'DELETE' }
        );
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        // Verify broadcastToApp was called exactly once with worktree-deletion-failed,
        // and the payload contains ALL associated session IDs.
        const broadcastSpy = mockBroadcastToApp;
        const failedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-failed' && message.taskId === jobId;
          }
        );
        expect(failedCalls.length).toBe(1);

        const broadcastSessionIds = (failedCalls[0][0] as { sessionIds: string[] }).sessionIds;
        expect(broadcastSessionIds).toContain(session1.id);
        expect(broadcastSessionIds).toContain(session2.id);
        expect(broadcastSessionIds.length).toBe(2);
      });

      it('should block deletion when branch has an open PR (sync path)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        // getCurrentBranch returns the branch name for the worktree
        mockGit.getCurrentBranch.mockImplementation(async () => 'feature-1');

        // findOpenPullRequest returns an open PR
        mockFindOpenPullRequest.mockImplementation(async () => ({ number: 42, title: 'My PR' }));

        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}`,
          { method: 'DELETE' }
        );

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('open PR #42');
        expect(body.error).toContain('feature-1');
      });

      it('should allow deletion with force=true even when branch has an open PR', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        mockGit.getCurrentBranch.mockImplementation(async () => 'feature-1');
        mockFindOpenPullRequest.mockImplementation(async () => ({ number: 99, title: 'Force PR' }));

        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}?force=true`,
          { method: 'DELETE' }
        );

        expect(res.status).toBe(200);
        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);
        expect(mockFindOpenPullRequest).not.toHaveBeenCalled();
      });

      it('should block deletion with 503 when the PR check could not run, distinct from an open PR (Issue #1295)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);
        const { worktreePath } = await setupWorktreeForDeletion(repo, repoPath);

        mockGit.getCurrentBranch.mockImplementation(async () => 'feature-1');

        // findOpenPullRequest throws an error (e.g., network failure) --
        // this is "the check could not run", not "the check found a PR",
        // so it must not map to the same 409 as an actual open PR.
        mockFindOpenPullRequest.mockImplementation(async () => {
          throw new Error('gh: command not found');
        });

        const encodedPath = encodeURIComponent(worktreePath);
        const res = await app.request(
          `/api/repositories/${repo.id}/worktrees/${encodedPath}`,
          { method: 'DELETE' }
        );

        // Deletion is still blocked (fail-closed), but as an
        // infrastructure failure (503), not a request conflict (409).
        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: string };
        expect(body.error).toMatch(/did not run/);
        expect(body.error).not.toContain('has open PR #');
      });

      it('should broadcast worktree-deletion-completed with empty sessionIds when repository is unregistered (orphan async path, refs #815)', async () => {
        // Refs #815. When the repository row is missing from the in-memory
        // registry but a worktree row / dir still references it, the deletion
        // service routes into git-less orphan cleanup. The route must emit
        // exactly one worktree-deletion-completed broadcast (NOT failed).
        //
        // Replaces an earlier PR #816 regression test which asserted the
        // worktree-deletion-failed broadcast contract — that contract is
        // now obsolete: the deletion service no longer gives up partway
        // when the repo is unregistered.
        const app = await createApp();

        // Do NOT register the repository. Use a worktreePath that resolves
        // INSIDE getRepositoriesDir() so the orphan path's security
        // boundary check passes. The path does not need to exist on disk —
        // fs.rm with force is a no-op on missing paths.
        const missingRepoId = '00000000-0000-4000-8000-000000000000';
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/orphan-repo/worktrees/wt-1`;

        const res = await app.request(
          `/api/repositories/${missingRepoId}/worktrees/${encodeURIComponent(worktreePath)}?async=true&force=true`,
          { method: 'DELETE' }
        );

        // Async path returns 202 Accepted immediately, even when the repo is missing.
        expect(res.status).toBe(202);
        const { jobId } = (await res.json()) as { accepted: boolean; jobId: string };

        // Drive the enqueued job deterministically (no background timer).
        await driveEnqueuedWorktreeDeleteJob(jobId);

        const broadcastSpy = mockBroadcastToApp;

        // Exactly one worktree-deletion-completed broadcast must be emitted with empty sessionIds.
        const completedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-completed' && message.taskId === jobId;
          }
        );
        expect(completedCalls.length).toBe(1);
        const payload = completedCalls[0][0] as { sessionIds: string[] };
        expect(payload.sessionIds).toEqual([]);

        // No failed broadcasts for this task.
        const failedCalls = broadcastSpy.mock.calls.filter(
          (call: unknown[]) => {
            const message = call[0] as { type: string; taskId?: string };
            return message.type === 'worktree-deletion-failed' && message.taskId === jobId;
          }
        );
        expect(failedCalls.length).toBe(0);
      });

      it('should return 409 when deletion already in progress in async mode and must not enqueue a job (Issue #1327)', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/feature-1`;

        const { _getDeletionsInProgress } = await import('../routes/worktrees.js');
        const deletionsInProgress = _getDeletionsInProgress();
        deletionsInProgress.add(worktreePath);

        try {
          const encodedPath = encodeURIComponent(worktreePath);
          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true`,
            { method: 'DELETE' }
          );

          expect(res.status).toBe(409);
          const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
          expect(jobs.length).toBe(0);
        } finally {
          deletionsInProgress.clear();
        }
      });

      it('should return 409 when pull is in progress in async mode and must not enqueue a job (Issue #1327)', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);
        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/feature-1`;

        const { _getPullsInProgress } = await import('../routes/worktrees.js');
        const pullsInProgress = _getPullsInProgress();
        pullsInProgress.add(worktreePath);

        try {
          const encodedPath = encodeURIComponent(worktreePath);
          const res = await app.request(
            `/api/repositories/${repo.id}/worktrees/${encodedPath}?async=true`,
            { method: 'DELETE' }
          );

          expect(res.status).toBe(409);
          const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
          expect(jobs.length).toBe(0);
        } finally {
          pullsInProgress.clear();
        }
      });
    });

    describe('POST /api/repositories/:id/worktrees/pull', () => {
      it('should return 404 for non-existent repository', async () => {
        const app = await createApp();

        const res = await app.request('/api/repositories/non-existent/worktrees/pull', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worktreePath: '/some/path', taskId: 'test-task' }),
        });
        expect(res.status).toBe(404);
      });

      it('should return 400 when worktree path is missing', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: 'test-task' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when taskId is missing', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worktreePath: '/some/path' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when worktree path is outside managed directory', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: '/other/path',
            taskId: 'test-task',
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('outside managed directory');
      });

      it('should return 400 when worktree does not belong to the repository', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Path is within managed dir but not a worktree of this repo
        const fakePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/nonexistent`;

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: fakePath,
            taskId: 'test-task',
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Invalid worktree path');
      });

      it('should return 202 and broadcast success for primary worktree', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(true));
        mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('main'));
        mockGit.pullFastForward.mockImplementation(() => Promise.resolve(3));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-pull',
          }),
        });

        expect(res.status).toBe(202);
        const body = (await res.json()) as { accepted: boolean };
        expect(body.accepted).toBe(true);

        // Wait for background operation
        await new Promise((resolve) => setTimeout(resolve, 200));

        const broadcastSpy = mockBroadcastToApp;
        const completedCall = broadcastSpy.mock.calls.find(
          (call: unknown[]) => {
            const m = call[0] as { type: string; taskId?: string };
            return m.type === 'worktree-pull-completed' && m.taskId === 'test-task-pull';
          }
        );
        expect(completedCall).toBeDefined();
        const msg = completedCall![0] as {
          type: string;
          taskId: string;
          worktreePath: string;
          branch: string;
          commitsPulled: number;
        };
        expect(msg.worktreePath).toBe(repoPath);
        expect(msg.branch).toBe('main');
        expect(msg.commitsPulled).toBe(3);
      });

      it('should return 202 and broadcast success for non-primary worktree', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        const worktreePath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/wt-001-abcd`;

        // Create worktree directory in memfs so stat() check passes
        fs.mkdirSync(worktreePath, { recursive: true });

        // Register worktree in DB so isWorktreeOf returns true
        const db = getDatabase();
        await db.insertInto('worktrees').values({
          id: 'wt-test-pull',
          repository_id: repo.id,
          path: worktreePath,
          index_number: 1,
        }).execute();

        mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(true));
        mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('feature-1'));
        mockGit.pullFastForward.mockImplementation(() => Promise.resolve(5));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath,
            taskId: 'test-task-pull-wt',
          }),
        });

        expect(res.status).toBe(202);

        // Wait for background operation
        await new Promise((resolve) => setTimeout(resolve, 200));

        const broadcastSpy = mockBroadcastToApp;
        const completedCall = broadcastSpy.mock.calls.find(
          (call: unknown[]) => {
            const m = call[0] as { type: string; taskId?: string };
            return m.type === 'worktree-pull-completed' && m.taskId === 'test-task-pull-wt';
          }
        );
        expect(completedCall).toBeDefined();
        const msg = completedCall![0] as {
          type: string;
          commitsPulled: number;
          branch: string;
        };
        expect(msg.commitsPulled).toBe(5);
        expect(msg.branch).toBe('feature-1');
      });

      it('should broadcast failure when working directory is dirty', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(false));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-dirty',
          }),
        });

        expect(res.status).toBe(202);

        // Wait for background operation
        await new Promise((resolve) => setTimeout(resolve, 200));

        const broadcastSpy = mockBroadcastToApp;
        const failedCall = broadcastSpy.mock.calls.find(
          (call: unknown[]) => {
            const m = call[0] as { type: string; taskId?: string };
            return m.type === 'worktree-pull-failed' && m.taskId === 'test-task-dirty';
          }
        );
        expect(failedCall).toBeDefined();
        const msg = failedCall![0] as {
          type: string;
          taskId: string;
          worktreePath: string;
          error: string;
        };
        expect(msg.error).toContain('uncommitted changes');
      });

      it('should broadcast failure when pull fails (branches diverged)', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(true));
        mockGit.pullFastForward.mockImplementation(() =>
          Promise.reject(new GitError('git pull failed: Not possible to fast-forward', 128, 'fatal: Not possible to fast-forward, aborting.'))
        );

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-diverged',
          }),
        });

        expect(res.status).toBe(202);

        // Wait for background operation
        await new Promise((resolve) => setTimeout(resolve, 200));

        const broadcastSpy = mockBroadcastToApp;
        const failedCall = broadcastSpy.mock.calls.find(
          (call: unknown[]) => {
            const m = call[0] as { type: string; taskId?: string };
            return m.type === 'worktree-pull-failed' && m.taskId === 'test-task-diverged';
          }
        );
        expect(failedCall).toBeDefined();
        const msg = failedCall![0] as {
          type: string;
          taskId: string;
          error: string;
        };
        expect(msg.error).toContain('fast-forward');
      });

      it('should return 409 when pull is already in progress for the same worktree', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Pre-populate the pull guard
        const { _getPullsInProgress } = await import('../routes/worktrees.js');
        const pullsInProgress = _getPullsInProgress();
        pullsInProgress.add(repoPath);

        try {
          const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              worktreePath: repoPath,
              taskId: 'test-task-dup',
            }),
          });

          expect(res.status).toBe(409);
          const body = (await res.json()) as { error: string };
          expect(body.error).toBe('Pull already in progress');
        } finally {
          pullsInProgress.clear();
        }
      });

      it('should clean up pullsInProgress guard after completion', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.isWorkingDirectoryClean.mockImplementation(() => Promise.resolve(true));
        mockGit.pullFastForward.mockImplementation(() => Promise.resolve(0));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-cleanup',
          }),
        });
        expect(res.status).toBe(202);

        // Wait for background operation
        await new Promise((resolve) => setTimeout(resolve, 200));

        // Verify guard was cleaned up
        const { _getPullsInProgress } = await import('../routes/worktrees.js');
        const pullsInProgress = _getPullsInProgress();
        expect(pullsInProgress.has(repoPath)).toBe(false);
      });

      it('should return 400 when worktree directory does not exist', async () => {
        const app = await createApp();
        const { repo } = await registerTestRepo(app);

        // Use a path within managed directory that does not exist on disk
        const nonExistentPath = `${TEST_CONFIG_DIR}/repositories/owner/test-repo/worktrees/wt-nonexistent`;

        // Register worktree in DB so ownership check passes
        const db = getDatabase();
        await db.insertInto('worktrees').values({
          id: 'wt-nonexistent',
          repository_id: repo.id,
          path: nonExistentPath,
          index_number: 99,
        }).execute();

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: nonExistentPath,
            taskId: 'test-task-nodir',
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('does not exist');
      });

      it('should return 409 when worktree is being deleted', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        // Pre-populate the deletion guard
        const { _getDeletionsInProgress } = await import('../routes/worktrees.js');
        const deletionsInProgress = _getDeletionsInProgress();
        deletionsInProgress.add(repoPath);

        try {
          const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              worktreePath: repoPath,
              taskId: 'test-task-deleting',
            }),
          });

          expect(res.status).toBe(409);
          const body = (await res.json()) as { error: string };
          expect(body.error).toBe('Worktree is being deleted');
        } finally {
          deletionsInProgress.clear();
        }
      });

      it('should return 400 when HEAD is detached', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('(detached)'));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-detached',
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('detached HEAD');
      });

      it('should return 400 when branch is unknown', async () => {
        const app = await createApp();
        const { repo, repoPath } = await registerTestRepo(app);

        mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('(unknown)'));

        const res = await app.request(`/api/repositories/${repo.id}/worktrees/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worktreePath: repoPath,
            taskId: 'test-task-unknown',
          }),
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('detached HEAD');
      });
    });
  });

  // ==========================================================================
  // Agents API
  // ==========================================================================

  describe('Agents API', () => {
    describe('GET /api/agents', () => {
      it('should return agents array with built-in Claude agent', async () => {
        const app = await createApp();
        const res = await app.request('/api/agents');
        expect(res.status).toBe(200);

        const body = (await res.json()) as { agents: AgentDefinition[] };
        expect(body.agents).toBeInstanceOf(Array);
        expect(body.agents.length).toBeGreaterThan(0);

        // Built-in Claude agent should exist
        const claudeAgent = body.agents.find((a) => a.isBuiltIn);
        expect(claudeAgent).toBeDefined();
      });
    });

    describe('GET /api/agents/:id', () => {
      it('should return agent by id', async () => {
        const app = await createApp();

        // Get agents first to find the built-in one
        const listRes = await app.request('/api/agents');
        const { agents } = (await listRes.json()) as { agents: AgentDefinition[] };
        const builtInAgent = agents.find((a) => a.isBuiltIn)!;

        const res = await app.request(`/api/agents/${builtInAgent.id}`);
        expect(res.status).toBe(200);

        const body = (await res.json()) as { agent: AgentDefinition };
        expect(body.agent.id).toBe(builtInAgent.id);
      });

      it('should return 404 for non-existent agent', async () => {
        const app = await createApp();
        const res = await app.request('/api/agents/non-existent');
        expect(res.status).toBe(404);
      });
    });

    describe('POST /api/agents', () => {
      it('should register a new custom agent', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent', commandTemplate: 'my-agent {{prompt}}' }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { agent: AgentDefinition };
        expect(body.agent.name).toBe('My Agent');
        expect(body.agent.commandTemplate).toBe('my-agent {{prompt}}');
        expect(body.agent.isBuiltIn).toBe(false);
      });

      it('should return 400 when name is missing', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandTemplate: 'my-agent {{prompt}}' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when commandTemplate is missing', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent' }),
        });
        expect(res.status).toBe(400);
      });

      it('should accept valid askingPatterns', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Test Agent',
            commandTemplate: 'test {{prompt}}',
            activityPatterns: {
              askingPatterns: ['Do you want.*\\?', '\\[y\\].*\\[n\\]'],
            },
          }),
        });
        expect(res.status).toBe(201);

        const body = (await res.json()) as { agent: AgentDefinition };
        expect(body.agent.activityPatterns?.askingPatterns).toEqual([
          'Do you want.*\\?',
          '\\[y\\].*\\[n\\]',
        ]);
      });

      it('should return 400 when askingPatterns contains invalid regex', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Test Agent',
            commandTemplate: 'test {{prompt}}',
            activityPatterns: {
              askingPatterns: ['[invalid regex'],
            },
          }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when any askingPattern is invalid', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Test Agent',
            commandTemplate: 'test {{prompt}}',
            activityPatterns: {
              askingPatterns: ['valid.*', '(unclosed', 'also-valid'],
            },
          }),
        });
        expect(res.status).toBe(400);
      });
    });

    describe('PATCH /api/agents/:id', () => {
      it('should update an agent', async () => {
        const app = await createApp();

        // Create a custom agent first
        const createRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent', commandTemplate: 'my-agent {{prompt}}' }),
        });
        const { agent: created } = (await createRes.json()) as { agent: AgentDefinition };

        // Update it
        const res = await app.request(`/api/agents/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Updated Name' }),
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { agent: AgentDefinition };
        expect(body.agent.name).toBe('Updated Name');
      });

      it('should return 404 for non-existent agent', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents/non-existent', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'New Name' }),
        });
        expect(res.status).toBe(404);
      });

      it('should accept valid askingPatterns on update', async () => {
        const app = await createApp();

        // Create a custom agent first
        const createRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent', commandTemplate: 'my-agent {{prompt}}' }),
        });
        const { agent: created } = (await createRes.json()) as { agent: AgentDefinition };

        // Update with valid askingPatterns
        const res = await app.request(`/api/agents/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activityPatterns: {
              askingPatterns: ['Do you want.*\\?', '\\[y\\].*\\[n\\]'],
            },
          }),
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { agent: AgentDefinition };
        expect(body.agent.activityPatterns?.askingPatterns).toEqual([
          'Do you want.*\\?',
          '\\[y\\].*\\[n\\]',
        ]);
      });

      it('should return 400 when askingPatterns contains invalid regex on update', async () => {
        const app = await createApp();

        // Create a custom agent first
        const createRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent', commandTemplate: 'my-agent {{prompt}}' }),
        });
        const { agent: created } = (await createRes.json()) as { agent: AgentDefinition };

        // Update with invalid askingPatterns
        const res = await app.request(`/api/agents/${created.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activityPatterns: {
              askingPatterns: ['[invalid regex'],
            },
          }),
        });
        expect(res.status).toBe(400);
      });
    });

    describe('DELETE /api/agents/:id', () => {
      it('should delete a custom agent', async () => {
        const app = await createApp();

        // Create a custom agent first
        const createRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Agent', commandTemplate: 'my-agent {{prompt}}' }),
        });
        const { agent: created } = (await createRes.json()) as { agent: AgentDefinition };

        // Delete it
        const res = await app.request(`/api/agents/${created.id}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);
      });

      it('should return 400 when trying to delete built-in agent', async () => {
        const app = await createApp();

        // Get agents to find built-in one
        const listRes = await app.request('/api/agents');
        const { agents } = (await listRes.json()) as { agents: AgentDefinition[] };
        const builtInAgent = agents.find((a) => a.isBuiltIn)!;

        const res = await app.request(`/api/agents/${builtInAgent.id}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 for built-in agent even when it is in use by sessions', async () => {
        const app = await createApp();

        // Get agents to find built-in one
        const listRes = await app.request('/api/agents');
        const { agents } = (await listRes.json()) as { agents: AgentDefinition[] };
        const builtInAgent = agents.find((a) => a.isBuiltIn)!;

        // Create a session using the built-in agent
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: builtInAgent.id,
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Try to delete the built-in agent - should return 400, not 409
        // Built-in check should happen before in-use check
        const res = await app.request(`/api/agents/${builtInAgent.id}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(400);

        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Built-in');
      });

      it('should return 404 for non-existent agent', async () => {
        const app = await createApp();

        const res = await app.request('/api/agents/non-existent', {
          method: 'DELETE',
        });
        expect(res.status).toBe(404);
      });

      it('should return 409 when agent is in use by active session', async () => {
        const app = await createApp();

        // Create a custom agent first
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'My Custom Agent', commandTemplate: 'custom-agent {{prompt}}' }),
        });
        const { agent: customAgent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create a session using this custom agent
        const createSessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: customAgent.id,
          }),
        });
        expect(createSessionRes.status).toBe(201);

        // Try to delete the agent while session is active
        const deleteRes = await app.request(`/api/agents/${customAgent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        expect(body.error).toContain('in use');
      });

      it('should return 409 with correct count when multiple sessions use the agent', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Shared Agent', commandTemplate: 'shared-agent {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create two sessions using this agent
        const session1Res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: agent.id,
            title: 'First Session',
          }),
        });
        expect(session1Res.status).toBe(201);

        const session2Res = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: agent.id,
            title: 'Second Session',
          }),
        });
        expect(session2Res.status).toBe(201);

        // Try to delete the agent
        const deleteRes = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        expect(body.error).toContain('2 session(s)');
        expect(body.error).toContain('First Session');
        expect(body.error).toContain('Second Session');
      });

      it('should use session ID in error when session has no title', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Test Agent', commandTemplate: 'test-agent {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create a session WITHOUT title
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: agent.id,
            // No title
          }),
        });
        const { session } = (await sessionRes.json()) as { session: Session };

        // Try to delete the agent
        const deleteRes = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        // Should contain session ID since no title was provided
        expect(body.error).toContain(session.id);
      });

      it('should not modify agent when delete is rejected with 409', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Protected Agent',
            commandTemplate: 'protected {{prompt}}',
            description: 'Should remain unchanged',
          }),
        });
        const { agent: originalAgent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create a session using this agent
        await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: originalAgent.id,
          }),
        });

        // Try to delete - should fail
        const deleteRes = await app.request(`/api/agents/${originalAgent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        // Verify agent still exists and is unchanged
        const getRes = await app.request(`/api/agents/${originalAgent.id}`);
        expect(getRes.status).toBe(200);

        const { agent } = (await getRes.json()) as { agent: AgentDefinition };
        expect(agent.name).toBe(originalAgent.name);
        expect(agent.commandTemplate).toBe(originalAgent.commandTemplate);
        expect(agent.description).toBe(originalAgent.description);
      });

      it('should allow deleting agent after all sessions are deleted', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Deletable Agent', commandTemplate: 'deletable {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create a session using this agent
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: agent.id,
          }),
        });
        const { session } = (await sessionRes.json()) as { session: Session };

        // Try to delete - should fail
        const deleteRes1 = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes1.status).toBe(409);

        // Delete the session
        const deleteSessionRes = await app.request(`/api/sessions/${session.id}`, {
          method: 'DELETE',
        });
        expect(deleteSessionRes.status).toBe(200);

        // Now deleting the agent should succeed
        const deleteRes2 = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes2.status).toBe(200);

        const body = (await deleteRes2.json()) as { success: boolean };
        expect(body.success).toBe(true);

        // Verify agent is gone
        const getRes = await app.request(`/api/agents/${agent.id}`);
        expect(getRes.status).toBe(404);
      });

      it('should return 409 when agent is used only by inactive sessions', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Inactive Test Agent', commandTemplate: 'inactive-test {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Mark a fake server as alive so the session won't be inherited by this server
        const fakeServerPid = 99999;
        mockProcess.markAlive(fakeServerPid);

        // Directly write an inactive session to SQLite database (not in memory)
        // Using a "live" serverPid means it belongs to another server (not inherited by this one)
        const db = getDatabase();
        const createdAt = new Date().toISOString();
        await db.insertInto('sessions').values({
          id: 'inactive-session-1',
          type: 'quick',
          location_path: '/test/path',
          server_pid: fakeServerPid,
          created_at: createdAt,
          title: 'Inactive Session',
        }).execute();
        await db.insertInto('workers').values({
          id: 'worker-1',
          session_id: 'inactive-session-1',
          type: 'agent',
          name: 'Agent',
          agent_id: agent.id,
          pid: 88888,
          created_at: createdAt,
        }).execute();

        // Try to delete the agent - should fail because of inactive session in persistence
        const deleteRes = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        expect(body.error).toContain('1 session(s)');
        expect(body.error).toContain('(inactive)');
        expect(body.error).toContain('Inactive Session');
      });

      it('should return 409 with correct breakdown for mixed active/inactive sessions', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Mixed Test Agent', commandTemplate: 'mixed-test {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create an active session via API
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'quick',
            locationPath: '/test/path',
            agentId: agent.id,
            title: 'Active Session',
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Mark a fake server as alive so the session won't be inherited by this server
        const fakeServerPid = 99999;
        mockProcess.markAlive(fakeServerPid);

        // Add an inactive session directly to SQLite database (different ID, not in memory)
        // Using a "live" serverPid means it belongs to another server
        const db = getDatabase();
        const createdAt = new Date().toISOString();
        await db.insertInto('sessions').values({
          id: 'inactive-session-2',
          type: 'quick',
          location_path: '/test/path',
          server_pid: fakeServerPid,
          created_at: createdAt,
          title: 'Inactive Session',
        }).execute();
        await db.insertInto('workers').values({
          id: 'worker-2',
          session_id: 'inactive-session-2',
          type: 'agent',
          name: 'Agent',
          agent_id: agent.id,
          pid: 88888,
          created_at: createdAt,
        }).execute();

        // Try to delete the agent - should show both active and inactive
        const deleteRes = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        expect(body.error).toContain('2 session(s)');
        expect(body.error).toContain('1 active');
        expect(body.error).toContain('1 inactive');
        expect(body.error).toContain('Active Session');
        expect(body.error).toContain('Inactive Session');
      });

      it('should return 409 when agent is in use by worktree session', async () => {
        const app = await createApp();

        // Create a custom agent
        const createAgentRes = await app.request('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Worktree Agent', commandTemplate: 'worktree-agent {{prompt}}' }),
        });
        const { agent } = (await createAgentRes.json()) as { agent: AgentDefinition };

        // Create a worktree session using this agent
        const sessionRes = await app.request('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'worktree',
            locationPath: TEST_REPO_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'main',
            agentId: agent.id,
            title: 'Worktree Session',
          }),
        });
        expect(sessionRes.status).toBe(201);

        // Try to delete the agent while worktree session is active
        const deleteRes = await app.request(`/api/agents/${agent.id}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(409);

        const body = (await deleteRes.json()) as { error: string };
        expect(body.error).toContain('in use');
        expect(body.error).toContain('Worktree Session');
      });
    });
  });

  // ==========================================================================
  // System API
  // ==========================================================================

  describe('System API', () => {
    describe('POST /api/system/open', () => {
      it('should open a directory path', async () => {
        const app = await createApp();

        // Create the directory in memfs
        fs.mkdirSync('/path/to/directory', { recursive: true });

        const res = await app.request('/api/system/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '/path/to/directory' }),
        });
        expect(res.status).toBe(200);

        const body = (await res.json()) as { success: boolean };
        expect(body.success).toBe(true);
        expect(mockOpen).toHaveBeenCalled();
      });

      it('should open parent directory for a file path', async () => {
        const app = await createApp();

        // Create file in memfs
        fs.mkdirSync('/path/to', { recursive: true });
        fs.writeFileSync('/path/to/file.txt', 'content');

        const res = await app.request('/api/system/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '/path/to/file.txt' }),
        });
        expect(res.status).toBe(200);

        // Should open parent directory, not file
        expect(mockOpen).toHaveBeenCalledWith('/path/to');
      });

      it('should return 400 when path is missing', async () => {
        const app = await createApp();

        const res = await app.request('/api/system/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(400);
      });

      it('should return 400 when path is whitespace only', async () => {
        const app = await createApp();

        const res = await app.request('/api/system/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '   ' }),
        });
        expect(res.status).toBe(400);
      });

      it('should return 404 when path does not exist', async () => {
        const app = await createApp();

        const res = await app.request('/api/system/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '/non-existent/path' }),
        });
        expect(res.status).toBe(404);
      });
    });
  });
});
