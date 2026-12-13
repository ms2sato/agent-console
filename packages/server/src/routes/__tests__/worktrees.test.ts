import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { onApiError } from '../../lib/error-handler.js';
import { api } from '../api.js';
import type { AppBindings } from '../../app-context.js';
import type { WorktreeService } from '../../services/worktree-service.js';
import type { RepositoryManager } from '../../services/repository-manager.js';
import { SessionManager } from '../../services/session-manager.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { AgentManager as AgentManagerClass } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import {
  defaultRepositoryLookup,
  defaultRepositoryEnvLookup,
} from '../../__tests__/utils/repository-lookup-mock.js';
import type { AgentManager } from '../../services/agent-manager.js';
import type { EmbeddedAgentManager } from '../../services/embedded-agent-manager.js';
import type { SuggestSessionMetadataFn } from '../../services/session-metadata-suggester.js';
import type {
  AgentDefinition,
  AppServerMessage,
  EmbeddedAgentDefinition,
  HookCommandResult,
  JobType,
  Repository,
  Session,
  Worktree,
  WorktreeDeletePayload,
} from '@agent-console/shared';
import { asAppContext, TEST_AUTH_USER } from '../../__tests__/test-utils.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { _getPullsInProgress, _getDeletionsInProgress } from '../worktrees.js';
import { CLAUDE_CODE_AGENT_ID } from '../../services/agent-manager.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import type { AuthUser } from '@agent-console/shared';
import type { CallerCommandContext } from '../../services/caller-command-execution.js';
import { JobQueue, type JobHandler } from '../../jobs/index.js';
import { registerWorktreeDeleteJobHandler } from '../../jobs/worktree-delete-job-handler.js';
import { createDatabaseForTest } from '../../database/connection.js';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';

// ---------------------------------------------------------------------------
// Typed test doubles
// ---------------------------------------------------------------------------
//
// WorktreeService / RepositoryManager / SessionManager / AgentManager /
// EmbeddedAgentManager are concrete classes with private fields (and, for
// all but WorktreeService, private constructors too), so a plain object
// implementing only the methods a route actually exercises cannot satisfy
// the class type structurally -- assigning it directly (or even asserting
// it with a single `as X`) is rejected by TypeScript as "neither type
// sufficiently overlaps with the other". Each helper below types its
// parameter as `Partial<X>`, so every provided method name and signature is
// checked against the real class (a stale or misspelled method name is a
// compile error), and performs exactly one assertion inside the helper body
// to bridge the private-member gap -- instead of a two-step `unknown`-then-X
// bypass at every call site, which skips both checks.
function asWorktreeService(stub: Partial<WorktreeService>): WorktreeService {
  return stub as WorktreeService;
}

function asRepositoryManager(stub: Partial<RepositoryManager>): RepositoryManager {
  return stub as RepositoryManager;
}

function asSessionManager(stub: Partial<SessionManager>): SessionManager {
  return stub as SessionManager;
}

function asAgentManager(stub: Partial<AgentManager>): AgentManager {
  return stub as AgentManager;
}

function asEmbeddedAgentManager(stub: Partial<EmbeddedAgentManager>): EmbeddedAgentManager {
  return stub as EmbeddedAgentManager;
}

/**
 * Minimal-but-valid `AgentDefinition` fixture. The route under test only
 * ever reads `.id` from the resolved agent (see routes/worktrees.ts); the
 * real `suggestSessionMetadata` (the only consumer of the other fields) is
 * replaced with a test double in every context that overrides an
 * `agentManager` and can reach the POST /worktrees creation route -- the
 * handful of `asAppContext(...)` calls in this file that omit
 * `suggestSessionMetadata` entirely are GET/DELETE-only contexts (or the
 * default `beforeEach` context, never mounted for a prompt-mode POST), so
 * they never reach the suggester regardless. The templates/capabilities
 * below are therefore never exercised -- they exist only to satisfy the
 * real `AgentDefinition` shape without a cast.
 */
function buildAgentDefinitionFixture(overrides: Pick<AgentDefinition, 'id' | 'name'>): AgentDefinition {
  return {
    isBuiltIn: true,
    createdAt: '2024-01-01T00:00:00.000Z',
    commandTemplate: '{{prompt}}',
    capabilities: {
      supportsContinue: false,
      supportsHeadlessMode: false,
      supportsActivityDetection: false,
    },
    ...overrides,
  };
}

/** Same rationale as {@link buildAgentDefinitionFixture}, for the embedded-agent registry. */
function buildEmbeddedAgentDefinitionFixture(
  overrides: Pick<EmbeddedAgentDefinition, 'id' | 'name'>,
): EmbeddedAgentDefinition {
  return {
    engine: 'openai-api',
    isBuiltIn: false,
    createdBy: TEST_AUTH_USER.id,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    provider: { baseUrl: 'http://localhost:11434/v1', model: 'test-model' },
    ...overrides,
  };
}

/**
 * Minimal-but-valid `Session` fixture for `sessionManager.createSession`
 * test doubles that only capture the call's ARGUMENTS (never asserted on
 * the resolved value itself -- `broadcastToApp` is a no-op in every test
 * using this fixture, so the returned session only ever reaches a discarded
 * broadcast payload).
 */
function buildSessionFixture(overrides: Partial<Session> & Pick<Session, 'id'>): Session {
  // `Partial<Session>` flattens the discriminated union's `type` field into
  // `'worktree' | 'quick'`, so the spread below can no longer be checked
  // against the narrower `Session` union without a cast -- same single-
  // assertion bridging pattern as the `asXxx` helpers at the top of this
  // file.
  return {
    type: 'quick',
    locationPath: '/test/quick-session',
    status: 'active',
    activationState: 'running',
    createdAt: '2024-01-01T00:00:00.000Z',
    workers: [],
    isShared: false,
    prepareForConversion: null,
    recoveryState: 'healthy',
    ...overrides,
  } as Session;
}

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const TEST_CONFIG_DIR = '/test/config';
const REPO_PATH = `${TEST_CONFIG_DIR}/repositories/owner/repo`;

const TEST_REPO: Repository = {
  id: 'repo-1',
  name: 'test-repo',
  path: REPO_PATH,
  createdAt: new Date().toISOString(),
  orchestratorSessionIds: [],
  clonedSourceRepoPath: null,
};

const WORKTREE_PATH = `${REPO_PATH}/worktrees/wt-1`;

// ---------------------------------------------------------------------------
// Mock services
// ---------------------------------------------------------------------------

function createMockWorktreeService(): WorktreeService {
  return asWorktreeService({
    listWorktrees: mock(() => Promise.resolve({ worktrees: [], pathStatus: 'ok' as const })),
    // Pre-create accessibility probe (Issue #854). Default to success so
    // tests that don't care about the probe see the legacy behaviour;
    // probe-failure tests override per-call.
    verifyRepoAccessible: mock(() => Promise.resolve()),
    // Issue #921 pre-check: default no-op (repo has commits). Tests that
    // exercise the empty-repo branch override this per-call.
    ensureRepoHasCommits: mock(() => Promise.resolve()),
    isWorktreeOf: mock(() => Promise.resolve(true)),
    getDefaultBranch: mock(() => Promise.resolve('main')),
    executeHookCommand: mock(() => Promise.resolve({ success: true })),
    removeWorktree: mock(() => Promise.resolve({ success: true })),
    removeOrphanedWorktree: mock(() => Promise.resolve()),
    getWorktreeIndexNumber: mock(() => Promise.resolve(0)),
    // Default no-op for createWorktree; overridden in tests that exercise
    // the POST /worktrees route.
    createWorktree: mock(() => Promise.resolve({ worktreePath: '', error: 'not implemented in mock' })),
  });
}

function createMockRepositoryManager(): RepositoryManager {
  return asRepositoryManager({
    getRepository: mock((id: string) => (id === TEST_REPO.id ? TEST_REPO : undefined)),
    getAllRepositories: mock(() => [TEST_REPO]),
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Worktrees API', () => {
  let app: Hono<AppBindings>;
  let mockWorktreeService: WorktreeService;
  let mockRepositoryManager: RepositoryManager;

  beforeEach(() => {
    resetGitMocks();

    mockWorktreeService = createMockWorktreeService();
    mockRepositoryManager = createMockRepositoryManager();

    // Setup memfs with the worktree directory structure
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      [`${REPO_PATH}/.keep`]: '',
      [`${WORKTREE_PATH}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    // Set default git mock behavior
    mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('feature-branch'));

    // Build the Hono app with mocked services
    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({
        repositoryManager: mockRepositoryManager,
        worktreeService: mockWorktreeService,
        // No owning session (live or paused) found by default -> the pull
        // route's identity resolution falls back to authUser.username,
        // matching every existing pull-route test's expectation below.
        sessionManager: asSessionManager({
          getAllSessions: () => [],
          resolveWorktreeOwnerUsername: () => Promise.resolve(null),
        }),
      }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(() => {
    _getPullsInProgress().clear();
    _getDeletionsInProgress().clear();
    cleanupMemfs();
  });

  // =========================================================================
  // GET /api/repositories/:id/worktrees
  // =========================================================================

  describe('GET /api/repositories/:id/worktrees', () => {
    it('should return 404 for unknown repository ID', async () => {
      const res = await app.request('/api/repositories/unknown-id/worktrees', {
        method: 'GET',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Repository');
    });

    it('should return worktrees array for valid repo', async () => {
      const mockWorktrees = [
        { path: WORKTREE_PATH, branch: 'feature-1', isMainWorktree: false },
      ];
      (mockWorktreeService.listWorktrees as ReturnType<typeof mock>)
        .mockImplementation(() => Promise.resolve({ worktrees: mockWorktrees, pathStatus: 'inaccessible' }));

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'GET',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as { worktrees: unknown[]; pathStatus: string };
      expect(body.worktrees).toBeArray();
      expect(body.worktrees).toHaveLength(1);
      expect(body.pathStatus).toBe('inaccessible');
    });
  });

  // =========================================================================
  // POST /api/repositories/:id/worktrees  (Issue #838: requestUsername plumbing)
  // =========================================================================

  describe('POST /api/repositories/:id/worktrees (Issue #838 requestUsername plumbing)', () => {
    /**
     * The route handler kicks worktree creation off in a fire-and-forget
     * background promise; the HTTP response returns 202 immediately. To
     * deterministically observe the inner `worktreeService.createWorktree`
     * call, the mock resolves a promise the test awaits before asserting.
     */
    function createCapturingWorktreeMock() {
      let resolveCall!: (args: Parameters<WorktreeService['createWorktree']>) => void;
      const captured = new Promise<Parameters<WorktreeService['createWorktree']>>((resolve) => {
        resolveCall = resolve;
      });
      const mockFn = mock<WorktreeService['createWorktree']>((...args) => {
        resolveCall(args);
        // Return error so the route's success-broadcast path is skipped --
        // the test only needs to observe the createWorktree call args.
        return Promise.resolve({ worktreePath: '', error: 'short-circuit for test' });
      });
      return { mockFn, captured };
    }

    it("forwards authUser.username as requestUsername to worktreeService.createWorktree", async () => {
      // Mock the agent manager so the route passes the agent validation.
      const mockAgentManager = asAgentManager({
        getAgent: mock(() => buildAgentDefinitionFixture({ id: 'claude-code-builtin', name: 'Claude Code' })),
      });

      const { mockFn: createCapture, captured } = createCapturingWorktreeMock();
      mockWorktreeService.createWorktree = createCapture;

      // Re-mount the app with the augmented appContext (agentManager +
      // sessionManager + broadcastToApp + suggestSessionMetadata). The
      // default suggestSessionMetadata is not invoked because we use
      // `mode: 'custom'`, which uses the explicit branch verbatim.
      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          // sessionManager is invoked downstream by createWorktreeWithSession
          // only when the worktree creation succeeds; the short-circuit error
          // above ensures it never runs.
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-838',
            mode: 'custom',
            branch: 'issue-838-feature',
            baseBranch: 'main',
            useRemote: false,
            autoStartSession: false,
            agentId: 'claude-code-builtin',
          }),
        },
      );

      expect(res.status).toBe(202);

      // The route's fire-and-forget call MUST run before the test ends.
      // The promise resolves the moment createWorktree is invoked.
      const args = await captured;
      // Signature: (repoPath, branch, repoId, baseBranch, requestUsername)
      expect(args[0]).toBe(REPO_PATH);
      expect(args[1]).toBe('issue-838-feature');
      expect(args[2]).toBe(TEST_REPO.id);
      // The default SingleUserMode used by asAppContext is constructed with
      // TEST_AUTH_USER (username='testuser'), so the route MUST forward
      // 'testuser' as the 5th positional arg.
      expect(args[4]).toBe('testuser');
    });

    it("forwards authUser.username as requestUser to suggestSessionMetadata (Issue #856)", async () => {
      // For `mode: 'prompt'`, the route invokes `suggestSessionMetadata` to
      // auto-generate a branch name + title. After Issue #856 the route must
      // thread `authUser.username` down so the headless agent command runs
      // as the requesting user in multi-user mode (via runAsUser inside the
      // suggester). The default SingleUserMode used by asAppContext is
      // constructed with TEST_AUTH_USER (username='testuser'), so we assert
      // the route forwards 'testuser' as `requestUser`.
      const mockAgentManager = asAgentManager({
        getAgent: mock(() => buildAgentDefinitionFixture({ id: 'claude-code-builtin', name: 'Claude Code' })),
      });

      // Capture the args the suggester receives. Resolve to an error so the
      // downstream worktree creation falls back to `task-<timestamp>` and we
      // do not need to mock the success-broadcast path further.
      let resolveSuggestionCall!: (args: Parameters<SuggestSessionMetadataFn>) => void;
      const suggestionCaptured = new Promise<Parameters<SuggestSessionMetadataFn>>((resolve) => {
        resolveSuggestionCall = resolve;
      });
      const suggestionMock = mock<SuggestSessionMetadataFn>((...args) => {
        resolveSuggestionCall(args);
        return Promise.resolve({ branch: undefined, title: undefined, error: 'short-circuit for test' });
      });

      // Short-circuit the worktree creation so we do not exercise the full
      // pipeline; we only care that the suggester was called with the right
      // requestUser.
      const { mockFn: createCapture } = createCapturingWorktreeMock();
      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: suggestionMock,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-856',
            mode: 'prompt',
            initialPrompt: 'Add a dark mode toggle',
            baseBranch: 'main',
            useRemote: false,
            autoStartSession: false,
            agentId: 'claude-code-builtin',
          }),
        },
      );

      expect(res.status).toBe(202);

      // The suggester is invoked from the fire-and-forget IIFE; await the
      // captured-args promise so we observe the call deterministically.
      const args = await suggestionCaptured;
      const req = args[0];
      expect(req.prompt).toBe('Add a dark mode toggle');
      expect(req.repositoryPath).toBe(REPO_PATH);
      // Primary assertion: requestUser must equal the authenticated OS user.
      expect(req.requestUser).toBe('testuser');
    });
  });

  // =========================================================================
  // POST /api/repositories/:id/worktrees (Issue #1286: shared worktree
  // sessions, DB-backed binding per Release 2 --
  // docs/design/shared-orchestrator-session.md §"Shared-Account Set and
  // Per-Repository Binding (DB-backed)"). Mirrors POST /api/sessions (see
  // sessions.test.ts's "shared sessions" describe block) for the personal
  // branch; the shared branch diverges from it -- a shared worktree session
  // consults the repository's BOUND account
  // (`RepositoryManager.getSharedAccountUserId`), not a registry-wide
  // default. `body.shared` is translated into createdBy/initiatedBy
  // ownership and the whole creation pipeline (createWorktree, session
  // creation) runs under `requestUsername`.
  // =========================================================================

  describe('POST /api/repositories/:id/worktrees (Issue #1286 shared worktree sessions)', () => {
    const mockAgentManager = asAgentManager({
      getAgent: mock(() => buildAgentDefinitionFixture({ id: 'claude-code-builtin', name: 'Claude Code' })),
    });

    /**
     * The route kicks off worktree creation in a fire-and-forget IIFE; the
     * mock resolves a promise the test awaits before asserting the args it
     * was called with (mirrors createCapturingWorktreeMock above, but
     * resolves a success shape so the pipeline continues to session
     * creation instead of short-circuiting).
     */
    function createCapturingCreateWorktreeMock(worktreePath: string) {
      let resolveCall!: (args: Parameters<WorktreeService['createWorktree']>) => void;
      const captured = new Promise<Parameters<WorktreeService['createWorktree']>>((resolve) => {
        resolveCall = resolve;
      });
      const mockFn = mock<WorktreeService['createWorktree']>((...args) => {
        resolveCall(args);
        return Promise.resolve({ worktreePath, index: 0 });
      });
      return { mockFn, captured };
    }

    function createCapturingSessionMock() {
      let resolveCall!: (args: Parameters<SessionManager['createSession']>) => void;
      const captured = new Promise<Parameters<SessionManager['createSession']>>((resolve) => {
        resolveCall = resolve;
      });
      const mockFn = mock<SessionManager['createSession']>((...args) => {
        resolveCall(args);
        return Promise.resolve(buildSessionFixture({ id: 'session-shared-1' }));
      });
      return { mockFn, captured };
    }

    /** The bound account's `users.id` used by the "bound + resolvable" fixtures below. */
    const BOUND_SHARED_USER_ID = 'shared-user-id';

    /**
     * Builds a real SharedAccountRegistry via `createFromDb`, backed by a
     * fake SharedAccountRepository + UserRepository, mirroring
     * sessions.test.ts's setupCommon pattern. The registry's public API
     * (isEnabled / getEntry / isSharedUserId) is exercised for real; only the
     * DB-backed `list()` + OS lookup + `users` upsert are faked.
     *
     * `opts.resolvable: false` simulates a bound account whose OS account no
     * longer resolves (kept in the SET per the registry's own contract, but
     * `resolvable: false`).
     */
    async function createSharedAccountRegistry(opts: { enabled: boolean; resolvable?: boolean }): Promise<SharedAccountRegistry> {
      if (!opts.enabled) {
        return SharedAccountRegistry.createDisabled();
      }
      const resolvable = opts.resolvable ?? true;
      const fakeUserRepository = {
        upsertByOsUid: mock((_uid: number, username: string, homeDir: string) =>
          Promise.resolve({ id: BOUND_SHARED_USER_ID, username, homeDir } satisfies AuthUser),
        ),
        findById: mock(() => Promise.resolve(null)),
        getPreferences: mock(() => Promise.resolve(null)),
        setPreferences: mock(() => Promise.resolve(true)),
        findByUsername: async () => null,
        findAll: async () => [],
        getOsUidById: mock(() => Promise.resolve(6000)),
        refreshOsIdentity: mock((id: string, username: string, homeDir: string) =>
          Promise.resolve({ id, username, homeDir }),
        ),
      };
      return SharedAccountRegistry.createFromDb({
        sharedAccountRepository: {
          list: async () => [{ userId: BOUND_SHARED_USER_ID, username: 'shared-user', createdAt: '2024-01-01T00:00:00.000Z', createdBy: null }],
          register: async () => {},
          unregister: async () => true,
          countBoundRepositories: async () => 0,
          countSessions: async () => 0,
        },
        userRepository: fakeUserRepository,
        lookupOsUser: () => Promise.resolve(resolvable ? { uid: 6000, homeDir: '/home/shared-user' } : null),
      });
    }

    /** Builds a RepositoryManager mock whose `getSharedAccountUserId` resolves to `boundUserId`. */
    function createMockRepositoryManagerWithBinding(boundUserId: string | null): RepositoryManager {
      return asRepositoryManager({
        getRepository: mock((id: string) => (id === TEST_REPO.id ? TEST_REPO : undefined)),
        getAllRepositories: mock(() => [TEST_REPO]),
        getSharedAccountUserId: mock(() => Promise.resolve(boundUserId)),
      });
    }

    it('shared:true + repository has no bound account -> 400 with exact message, createWorktree not called', async () => {
      const sharedAccountRegistry = await createSharedAccountRegistry({ enabled: false });
      const repositoryManager = createMockRepositoryManagerWithBinding(null);
      const { mockFn: createCapture } = createCapturingCreateWorktreeMock(WORKTREE_PATH);
      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
          sharedAccountRegistry,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-1286-unbound',
          mode: 'custom',
          branch: 'feature/shared-unbound',
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          agentId: 'claude-code-builtin',
          shared: true,
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('This repository has no shared account bound; bind one in Settings');
      // Failure happens synchronously (before the fire-and-forget block), so
      // the worktree creation pipeline must never have been entered.
      expect(createCapture).not.toHaveBeenCalled();
    });

    it('shared:true + bound account no longer resolves -> 400 with exact message, createWorktree not called', async () => {
      const sharedAccountRegistry = await createSharedAccountRegistry({ enabled: true, resolvable: false });
      const repositoryManager = createMockRepositoryManagerWithBinding(BOUND_SHARED_USER_ID);
      const { mockFn: createCapture } = createCapturingCreateWorktreeMock(WORKTREE_PATH);
      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
          sharedAccountRegistry,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-1286-unresolvable',
          mode: 'custom',
          branch: 'feature/shared-unresolvable',
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          agentId: 'claude-code-builtin',
          shared: true,
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('Shared account shared-user no longer resolves to an OS account');
      expect(createCapture).not.toHaveBeenCalled();
    });

    it('shared:true + bound account resolvable -> createWorktree + session creation run under the shared account', async () => {
      const sharedAccountRegistry = await createSharedAccountRegistry({ enabled: true });
      const repositoryManager = createMockRepositoryManagerWithBinding(BOUND_SHARED_USER_ID);
      const sharedEntry = sharedAccountRegistry.getEntry(BOUND_SHARED_USER_ID);
      expect(sharedEntry).toEqual({ username: 'shared-user', resolvable: true });
      const sharedUsername = sharedEntry!.username;

      const { mockFn: createCapture, captured: createCaptured } = createCapturingCreateWorktreeMock(WORKTREE_PATH);
      mockWorktreeService.createWorktree = createCapture;

      const { mockFn: sessionCapture, captured: sessionCaptured } = createCapturingSessionMock();

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: sessionCapture }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
          sharedAccountRegistry,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-1286-enabled',
          mode: 'custom',
          branch: 'feature/shared-enabled',
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: true,
          agentId: 'claude-code-builtin',
          shared: true,
        }),
      });

      expect(res.status).toBe(202);

      // createWorktree signature: (repoPath, branch, repoId, baseBranch, requestUsername)
      const createArgs = await createCaptured;
      expect(createArgs[4]).toBe(sharedUsername);

      // sessionManager.createSession signature: (sessionParams, context)
      const sessionArgs = await sessionCaptured;
      const context = sessionArgs[1] as { createdBy?: string; initiatedBy?: string };
      expect(context.createdBy).toBe(BOUND_SHARED_USER_ID);
      expect(context.initiatedBy).toBe(TEST_AUTH_USER.id);
    });

    it('shared:true + bound account resolvable -> prompt-mode suggestSessionMetadata receives the shared account username', async () => {
      const sharedAccountRegistry = await createSharedAccountRegistry({ enabled: true });
      const repositoryManager = createMockRepositoryManagerWithBinding(BOUND_SHARED_USER_ID);
      const sharedUsername = sharedAccountRegistry.getEntry(BOUND_SHARED_USER_ID)!.username;

      const { mockFn: createCapture } = createCapturingWorktreeMockShortCircuit();

      let resolveSuggestionCall!: (args: Parameters<SuggestSessionMetadataFn>) => void;
      const suggestionCaptured = new Promise<Parameters<SuggestSessionMetadataFn>>((resolve) => {
        resolveSuggestionCall = resolve;
      });
      const suggestionMock = mock<SuggestSessionMetadataFn>((...args) => {
        resolveSuggestionCall(args);
        return Promise.resolve({ branch: undefined, title: undefined, error: 'short-circuit for test' });
      });

      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: suggestionMock,
          sharedAccountRegistry,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-1286-prompt-shared',
          mode: 'prompt',
          initialPrompt: 'Add a shared-session feature',
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          agentId: 'claude-code-builtin',
          shared: true,
        }),
      });

      expect(res.status).toBe(202);

      const args = await suggestionCaptured;
      const req = args[0];
      expect(req.requestUser).toBe(sharedUsername);
    });

    it('default (no shared field) -> personal ownership (createdBy = authUser, initiatedBy undefined)', async () => {
      const sharedAccountRegistry = await createSharedAccountRegistry({ enabled: true });

      const { mockFn: createCapture, captured: createCaptured } = createCapturingCreateWorktreeMock(WORKTREE_PATH);
      mockWorktreeService.createWorktree = createCapture;

      const { mockFn: sessionCapture, captured: sessionCaptured } = createCapturingSessionMock();

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          sessionManager: asSessionManager({ createSession: sessionCapture }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
          sharedAccountRegistry,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(`/api/repositories/${TEST_REPO.id}/worktrees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: 'task-1286-default',
          mode: 'custom',
          branch: 'feature/personal',
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: true,
          agentId: 'claude-code-builtin',
        }),
      });

      expect(res.status).toBe(202);

      const createArgs = await createCaptured;
      // requestUsername forwarded to createWorktree must be the authenticated
      // user's OS username, unaffected by the (enabled but unused) registry.
      expect(createArgs[4]).toBe('testuser');

      const sessionArgs = await sessionCaptured;
      const context = sessionArgs[1] as { createdBy?: string; initiatedBy?: string };
      expect(context.createdBy).toBe(TEST_AUTH_USER.id);
      expect(context.initiatedBy).toBeUndefined();
    });

    /** Short-circuit variant used by the prompt-mode suggestion test, mirroring createCapturingWorktreeMock above. */
    function createCapturingWorktreeMockShortCircuit() {
      const mockFn = mock(() => Promise.resolve({ worktreePath: '', error: 'short-circuit for test' }));
      return { mockFn };
    }
  });

  // =========================================================================
  // POST /api/repositories/:id/worktrees (Issue #1038: embedded-agent
  // selection as the initial worker)
  // =========================================================================

  describe('POST /api/repositories/:id/worktrees (Issue #1038 embedded-agent selection)', () => {
    // Widened (agent-surface migration PR-B) so this mock can also serve as
    // the `terminal` surface of a real `AgentDirectory` -- the route's
    // embedded-agent validation now reads `agentDirectory.get('embedded', ...)`
    // instead of `embeddedAgentManager.getEmbeddedAgent(...)`, and the
    // `AgentDirectory` constructor requires a working `AgentSurface` for
    // every kind at construction time (compile-time exhaustiveness gate).
    const getAgent = mock(() => buildAgentDefinitionFixture({ id: 'claude-code-builtin', name: 'Claude Code' }));
    const mockAgentManager = asAgentManager({
      getAgent,
      kind: 'terminal' as const,
      list: () => [],
      get: () => {
        const agent = getAgent();
        return agent ? { kind: 'terminal' as const, agent } : undefined;
      },
      findByName: () => [],
    });

    // Widened the same way as mockAgentManager above, so it can serve as the
    // `embedded` surface of a real `AgentDirectory`.
    function createMockEmbeddedAgentManager(knownId: string) {
      const getEmbeddedAgent = mock((id: string) =>
        id === knownId ? buildEmbeddedAgentDefinitionFixture({ id: knownId, name: 'My Embedded Agent' }) : undefined,
      );
      return asEmbeddedAgentManager({
        getEmbeddedAgent,
        kind: 'embedded' as const,
        list: () => [],
        get: (id: string) => {
          const agent = getEmbeddedAgent(id);
          return agent ? { kind: 'embedded' as const, agent } : undefined;
        },
        findByName: () => [],
      });
    }

    // mockAgentManager / createMockEmbeddedAgentManager are typed as the real
    // AgentManager / EmbeddedAgentManager classes above (both of which
    // `implements AgentSurface<K>`, agent-surface migration PR-A), so they
    // are directly assignable here without further casting.
    function createAgentDirectory(knownEmbeddedId: string) {
      return new AgentDirectory({
        terminal: mockAgentManager,
        embedded: createMockEmbeddedAgentManager(knownEmbeddedId),
      });
    }

    /**
     * The route kicks off worktree creation in a fire-and-forget IIFE that
     * eventually calls `sessionManager.createSession`. Mirror
     * `createCapturingWorktreeMock` above: the mock resolves a promise the
     * test awaits before asserting, instead of polling with `Bun.sleep(0)`.
     */
    function createCapturingSessionMock() {
      let resolveCall!: (args: Parameters<SessionManager['createSession']>) => void;
      const captured = new Promise<Parameters<SessionManager['createSession']>>((resolve) => {
        resolveCall = resolve;
      });
      const mockFn = mock<SessionManager['createSession']>((...args) => {
        resolveCall(args);
        return Promise.resolve(buildSessionFixture({ id: 'session-1038-1' }));
      });
      return { mockFn, captured };
    }

    it('returns 400 when embeddedAgentId references an unknown embedded agent', async () => {
      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          agentDirectory: createAgentDirectory('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1038-unknown',
            mode: 'custom',
            branch: 'issue-1038-feature',
            baseBranch: 'main',
            useRemote: false,
            autoStartSession: false,
            embeddedAgentId: 'unknown-embedded-agent',
          }),
        },
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Embedded agent not found: unknown-embedded-agent');
    });

    it('forwards embeddedAgentId to createWorktreeWithSession with agentId undefined (happy path)', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          agentDirectory: createAgentDirectory('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1038-happy',
            mode: 'custom',
            branch: 'issue-1038-feature',
            baseBranch: 'main',
            useRemote: false,
            embeddedAgentId: 'known-embedded-agent',
          }),
        },
      );

      expect(res.status).toBe(202);

      await captured; // resolves as soon as createSession is invoked -- no sleep needed

      expect(createSessionMock).toHaveBeenCalledTimes(1);
      const sessionRequest = createSessionMock.mock.calls[0]![0];
      expect(sessionRequest.embeddedAgentId).toBe('known-embedded-agent');
      expect(sessionRequest.agentId).toBeUndefined();
    });

    it('regression: agentId-only request still forwards agentId with embeddedAgentId undefined', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1038-regression',
            mode: 'custom',
            branch: 'issue-1038-regression-feature',
            baseBranch: 'main',
            useRemote: false,
            agentId: 'claude-code-builtin',
          }),
        },
      );

      expect(res.status).toBe(202);

      await captured; // resolves as soon as createSession is invoked -- no sleep needed

      expect(createSessionMock).toHaveBeenCalledTimes(1);
      const sessionRequest = createSessionMock.mock.calls[0]![0];
      expect(sessionRequest.agentId).toBe('claude-code-builtin');
      expect(sessionRequest.embeddedAgentId).toBeUndefined();
    });

    it('forwards model and reasoningEffort to createWorktreeWithSession (Issue #1541)', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1541-model',
            mode: 'custom',
            branch: 'issue-1541-feature',
            baseBranch: 'main',
            useRemote: false,
            agentId: 'claude-code-builtin',
            model: 'claude-opus-4-6',
            reasoningEffort: 'high',
          }),
        },
      );

      expect(res.status).toBe(202);

      await captured; // resolves as soon as createSession is invoked -- no sleep needed

      expect(createSessionMock).toHaveBeenCalledTimes(1);
      const sessionRequest = createSessionMock.mock.calls[0]![0] as Parameters<
        SessionManager['createSession']
      >[0];
      expect(sessionRequest.model).toBe('claude-opus-4-6');
      expect(sessionRequest.reasoningEffort).toBe('high');
    });

    it('resolves {{REPO}} for the setup hook to the checkout directory name, not the display name', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));
      const renamedRepo: Repository = {
        ...TEST_REPO,
        name: 'Renamed Display Label',
        setupCommand: 'echo {{REPO}}',
      };

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: asRepositoryManager({
            getRepository: mock((id: string) => (id === renamedRepo.id ? renamedRepo : undefined)),
            getAllRepositories: mock(() => [renamedRepo]),
          }),
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${renamedRepo.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-repo-var',
            mode: 'custom',
            branch: 'repo-var-feature',
            baseBranch: 'main',
            useRemote: false,
            agentId: 'claude-code-builtin',
          }),
        },
      );

      expect(res.status).toBe(202);
      await captured;

      const hookCall = (mockWorktreeService.executeHookCommand as ReturnType<typeof mock>).mock.calls[0]!;
      expect(hookCall[0]).toBe('echo {{REPO}}');
      expect((hookCall[2] as { repo: string }).repo).toBe('repo');
    });

    it('forwards contextWindowTokens to createWorktreeWithSession (Issue #1554)', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          agentDirectory: createAgentDirectory('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1554-context-window',
            mode: 'custom',
            branch: 'issue-1554-feature',
            baseBranch: 'main',
            useRemote: false,
            embeddedAgentId: 'known-embedded-agent',
            model: 'qwen3:14b',
            contextWindowTokens: 32000,
          }),
        },
      );

      expect(res.status).toBe(202);

      await captured; // resolves as soon as createSession is invoked -- no sleep needed

      expect(createSessionMock).toHaveBeenCalledTimes(1);
      const sessionRequest = createSessionMock.mock.calls[0]![0] as Parameters<
        SessionManager['createSession']
      >[0];
      expect(sessionRequest.model).toBe('qwen3:14b');
      expect(sessionRequest.contextWindowTokens).toBe(32000);
    });

    it('regression: no-agent-specified request still defaults agentId with embeddedAgentId undefined', async () => {
      const { mockFn: createSessionMock, captured } = createCapturingSessionMock();
      mockWorktreeService.createWorktree = mock(() => Promise.resolve({ worktreePath: WORKTREE_PATH, index: 1 }));

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: mockAgentManager,
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          sessionManager: asSessionManager({ createSession: createSessionMock }),
          broadcastToApp: () => {},
          suggestSessionMetadata: mock(async () => ({ branch: '', title: '', error: 'unused' })),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1038-default',
            mode: 'custom',
            branch: 'issue-1038-default-feature',
            baseBranch: 'main',
            useRemote: false,
          }),
        },
      );

      expect(res.status).toBe(202);

      await captured; // resolves as soon as createSession is invoked -- no sleep needed

      expect(createSessionMock).toHaveBeenCalledTimes(1);
      const sessionRequest = createSessionMock.mock.calls[0]![0];
      // No agentId in request body -> selectedAgentId falls back to
      // CLAUDE_CODE_AGENT_ID (route default), forwarded unchanged.
      expect(sessionRequest.agentId).toBe('claude-code-builtin');
      expect(sessionRequest.embeddedAgentId).toBeUndefined();
    });
  });

  // =========================================================================
  // POST /api/repositories/:id/worktrees (Issue #1061: prompt mode +
  // embedded-agent combination)
  // =========================================================================

  describe('POST /api/repositories/:id/worktrees (Issue #1061 prompt mode + embedded-agent combination)', () => {
    /**
     * The route's worktree creation runs in a fire-and-forget background
     * promise; short-circuit it with an error result so the test only
     * needs to observe that the suggester ran, not the full success path.
     */
    function createCapturingWorktreeMock() {
      const mockFn = mock(() => Promise.resolve({ worktreePath: '', error: 'short-circuit for test' }));
      return { mockFn };
    }

    // Widened (agent-surface migration PR-B) so this mock can also serve as
    // the `embedded` surface of a real `AgentDirectory` -- the route's
    // embedded-agent validation now reads `agentDirectory.get('embedded', ...)`.
    function createMockEmbeddedAgentManager(knownId: string) {
      const getEmbeddedAgent = mock((id: string) =>
        id === knownId ? buildEmbeddedAgentDefinitionFixture({ id: knownId, name: 'My Embedded Agent' }) : undefined,
      );
      return asEmbeddedAgentManager({
        getEmbeddedAgent,
        kind: 'embedded' as const,
        list: () => [],
        get: (id: string) => {
          const agent = getEmbeddedAgent(id);
          return agent ? { kind: 'embedded' as const, agent } : undefined;
        },
        findByName: () => [],
      });
    }

    /**
     * Unlike the fixed-id mock used elsewhere in this file, this manager
     * echoes back whatever id it was asked for. That distinguishes which
     * terminal agent id the route actually resolved and forwarded to
     * `suggestSessionMetadata`, rather than always observing a single
     * hardcoded id regardless of the route's fallback logic.
     */
    function createEchoingAgentManager() {
      return asAgentManager({
        getAgent: mock((id: string) => buildAgentDefinitionFixture({ id, name: 'Mock Agent' })),
      });
    }

    /**
     * The route's terminal-agent resolution (`agentManager.getAgent(...)`,
     * feeding `suggestSessionMetadata`) is untouched by the agent-surface
     * migration and still reads `createEchoingAgentManager()` directly, not
     * `agentDirectory`. This test only needs `agentDirectory`'s `embedded`
     * surface (for the `embeddedAgentId` existence check), so the `terminal`
     * surface here is an unused stub satisfying the constructor's
     * compile-time exhaustiveness gate.
     */
    const emptyTerminalSurface = {
      kind: 'terminal' as const,
      list: () => [],
      get: () => undefined,
      findByName: () => [],
    };

    /**
     * Mirrors the capture helpers used elsewhere in this file: resolve a
     * promise with the call args so the test can await the fire-and-forget
     * IIFE deterministically, and short-circuit so the downstream success
     * path does not need to be mocked further.
     */
    function createCapturingSuggestionMock() {
      let resolveCall!: (args: Parameters<SuggestSessionMetadataFn>) => void;
      const captured = new Promise<Parameters<SuggestSessionMetadataFn>>((resolve) => {
        resolveCall = resolve;
      });
      const mockFn = mock<SuggestSessionMetadataFn>((...args) => {
        resolveCall(args);
        return Promise.resolve({ branch: undefined, title: undefined, error: 'short-circuit for test' });
      });
      return { mockFn, captured };
    }

    it('resolves the terminal agent fallback for suggestSessionMetadata when the initial worker uses an embedded agent', async () => {
      const { mockFn: suggestionMock, captured } = createCapturingSuggestionMock();

      const { mockFn: createCapture } = createCapturingWorktreeMock();
      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: createEchoingAgentManager(),
          embeddedAgentManager: createMockEmbeddedAgentManager('known-embedded-agent'),
          agentDirectory: new AgentDirectory({
            terminal: emptyTerminalSurface,
            embedded: createMockEmbeddedAgentManager('known-embedded-agent'),
          }),
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: suggestionMock,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1061-embedded',
            mode: 'prompt',
            initialPrompt: 'Add a dark mode toggle',
            baseBranch: 'main',
            useRemote: false,
            autoStartSession: false,
            embeddedAgentId: 'known-embedded-agent',
          }),
        },
      );

      expect(res.status).toBe(202);

      const args = await captured;
      const req = args[0];
      expect(req.agent.id).toBe(CLAUDE_CODE_AGENT_ID);
    });

    it('regression: an explicit non-default agentId is still forwarded to suggestSessionMetadata unchanged', async () => {
      const { mockFn: suggestionMock, captured } = createCapturingSuggestionMock();

      const { mockFn: createCapture } = createCapturingWorktreeMock();
      mockWorktreeService.createWorktree = createCapture;

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          agentManager: createEchoingAgentManager(),
          sessionManager: asSessionManager({ createSession: mock() }),
          broadcastToApp: () => {},
          suggestSessionMetadata: suggestionMock,
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: 'task-issue-1061-explicit',
            mode: 'prompt',
            initialPrompt: 'Add a dark mode toggle',
            baseBranch: 'main',
            useRemote: false,
            autoStartSession: false,
            agentId: 'custom-terminal-agent',
          }),
        },
      );

      expect(res.status).toBe(202);

      const args = await captured;
      const req = args[0];
      expect(req.agent.id).toBe('custom-terminal-agent');
      expect(req.agent.id).not.toBe(CLAUDE_CODE_AGENT_ID);
    });
  });

  // =========================================================================
  // POST /api/repositories/:id/worktrees/pull
  // =========================================================================

  describe('POST /api/repositories/:id/worktrees/pull', () => {
    const pullRequest = (worktreePath: string, taskId = 'task-1') => ({
      method: 'POST' as const,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath, taskId }),
    });

    it('should return 404 for unknown repository', async () => {
      const res = await app.request(
        '/api/repositories/unknown-id/worktrees/pull',
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Repository');
    });

    it('should return 400 when worktreePath is outside managed directory', async () => {
      const outsidePath = '/outside/managed/dir';
      // Create the directory in memfs so stat succeeds
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${REPO_PATH}/.keep`]: '',
        [`${WORKTREE_PATH}/.keep`]: '',
        [`${outsidePath}/.keep`]: '',
      });

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(outsidePath),
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('outside managed directory');
    });

    it('should return 400 for path traversal attempt', async () => {
      // Attempt to escape via /../
      const traversalPath = `${TEST_CONFIG_DIR}/repositories/owner/repo/worktrees/wt-1/../../../../../../etc/passwd`;

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(traversalPath),
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      // resolvePath normalizes the traversal, so it ends up outside managed dir
      expect(body.error).toContain('outside managed directory');
    });

    it('should return 400 when isWorktreeOf returns false', async () => {
      (mockWorktreeService.isWorktreeOf as ReturnType<typeof mock>)
        .mockImplementation(() => Promise.resolve(false));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Invalid worktree path');
    });

    it('should return 400 when worktree directory does not exist', async () => {
      const nonexistentPath = `${REPO_PATH}/worktrees/does-not-exist`;

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(nonexistentPath),
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('does not exist');
    });

    it('should return 400 for detached HEAD', async () => {
      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('(detached)'));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('detached HEAD');
    });

    it('should return 409 for concurrent pull guard', async () => {
      _getPullsInProgress().add(WORKTREE_PATH);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(409);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('already in progress');
    });

    it('should return 409 when deletion is in progress', async () => {
      _getDeletionsInProgress().add(WORKTREE_PATH);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(409);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('being deleted');
    });

    it('should return 202 for valid pull request', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);

      const body = (await res.json()) as { accepted: boolean };
      expect(body.accepted).toBe(true);
    });

    it('forwards authUser.username as requestUser to pullFastForward', async () => {
      // The pull is fire-and-forget; observe the pullFastForward invocation
      // deterministically by resolving a captured-args promise from inside
      // the mock. The default SingleUserMode used by asAppContext is
      // constructed with TEST_AUTH_USER (username='testuser'), so the route
      // MUST forward 'testuser' as the 2nd positional arg. Without this,
      // multi-user pull of an SSH-URL remote fails with Permission denied
      // because the git process runs as the server user rather than the
      // requesting user (no SSH_AUTH_SOCK, no gh auth token).
      let resolveCall!: (args: unknown[]) => void;
      const captured = new Promise<unknown[]>((resolve) => {
        resolveCall = resolve;
      });
      mockGit.pullFastForward.mockImplementation((...args: unknown[]) => {
        resolveCall(args);
        return Promise.resolve(0);
      });

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);

      const args = await captured;
      expect(args[0]).toBe(WORKTREE_PATH);
      expect(args[1]).toBe('testuser');
    });

    it('forwards authUser.username to getCurrentBranch when no session owns the path (Issue #1623)', async () => {
      // No session's locationPath matches WORKTREE_PATH (default beforeEach
      // sessionManager returns []), so the route's identity resolution falls
      // back to authUser.username for BOTH getCurrentBranch reads (the
      // detached-HEAD guard and the success-message branch read).
      //
      // Polarity measured: reverting the route to the pre-fix
      // `getCurrentBranch(worktreePath)` (no 2nd arg) makes both assertions
      // below fail (`toHaveBeenCalledWith` receives only 1 arg).
      let resolveSecondCall!: (args: unknown[]) => void;
      const secondCallCaptured = new Promise<unknown[]>((resolve) => {
        resolveSecondCall = resolve;
      });
      mockGit.getCurrentBranch.mockImplementation((...args: unknown[]) => {
        if (mockGit.getCurrentBranch.mock.calls.length >= 2) {
          resolveSecondCall(args);
        }
        return Promise.resolve('feature-branch');
      });

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);
      await secondCallCaptured;

      expect(mockGit.getCurrentBranch.mock.calls.length).toBe(2);
      expect(mockGit.getCurrentBranch.mock.calls[0]).toEqual([WORKTREE_PATH, 'testuser']);
      expect(mockGit.getCurrentBranch.mock.calls[1]).toEqual([WORKTREE_PATH, 'testuser']);
    });

    it('resolves the owning (shared, live-or-paused) session spawn user for both branch reads and pullFastForward (Issue #1623)', async () => {
      // sessionManager.resolveWorktreeOwnerUsername(worktreePath) resolves
      // to a shared account's username ('shared1') -- the route must thread
      // that INTO both getCurrentBranch reads AND pullFastForward, never
      // authUser.username ('testuser'). The live-vs-paused resolution logic
      // behind resolveWorktreeOwnerUsername itself is unit-tested directly
      // (three cases: live, paused, neither) in session-manager.test.ts's
      // own describe block; this test's job is the route's plumbing of
      // whatever that method returns, which is identical whether the
      // session backing it is live or paused -- the whole point of the
      // extraction (Issue #1868's design) is that the route no longer
      // needs to know which. `getAllSessions` returns [] here specifically
      // so this test ALSO discriminates against the pre-extraction route,
      // which called `sessionManager.getAllSessions().find(...)` inline
      // and would have missed a paused session entirely.
      //
      // Polarity measured: reverting routes/worktrees.ts to resolve
      // `pullIdentity` as always `authUser.username` (dropping the
      // `sessionManager.resolveWorktreeOwnerUsername(...)` call) makes
      // every assertion below observe 'testuser' instead of 'shared1',
      // failing all three `toEqual`/`toBe` checks.
      let resolveSecondBranchCall!: (args: unknown[]) => void;
      const secondBranchCallCaptured = new Promise<unknown[]>((resolve) => {
        resolveSecondBranchCall = resolve;
      });
      mockGit.getCurrentBranch.mockImplementation((...args: unknown[]) => {
        if (mockGit.getCurrentBranch.mock.calls.length >= 2) {
          resolveSecondBranchCall(args);
        }
        return Promise.resolve('feature-branch');
      });

      let resolvePullCall!: (args: unknown[]) => void;
      const pullCallCaptured = new Promise<unknown[]>((resolve) => {
        resolvePullCall = resolve;
      });
      mockGit.pullFastForward.mockImplementation((...args: unknown[]) => {
        resolvePullCall(args);
        return Promise.resolve(0);
      });

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: mockRepositoryManager,
          worktreeService: mockWorktreeService,
          sessionManager: asSessionManager({
            getAllSessions: () => [],
            resolveWorktreeOwnerUsername: () => Promise.resolve('shared1'),
          }),
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);
      await secondBranchCallCaptured;
      const pullArgs = await pullCallCaptured;

      expect(mockGit.getCurrentBranch.mock.calls.length).toBe(2);
      expect(mockGit.getCurrentBranch.mock.calls[0]).toEqual([WORKTREE_PATH, 'shared1']);
      expect(mockGit.getCurrentBranch.mock.calls[1]).toEqual([WORKTREE_PATH, 'shared1']);
      expect(pullArgs).toEqual([WORKTREE_PATH, 'shared1']);
    });

    it('should return 202 even when background pull encounters an error', async () => {
      // Simulate pullFastForward throwing — the fire-and-forget IIFE's
      // internal try-catch handles it, and the outer .catch() guards
      // against any unexpected escapes. Either way, the HTTP response
      // is 202 Accepted because it returns before the async work runs.
      mockGit.pullFastForward.mockImplementation(() => Promise.reject(new Error('network timeout')));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);

      const body = (await res.json()) as { accepted: boolean };
      expect(body.accepted).toBe(true);
    });

    it('should allow pull on primary worktree (repo root)', async () => {
      // The primary worktree is the repo root itself, which may be outside
      // the managed worktrees subdirectory. The route skips the boundary
      // check for the primary worktree.
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(REPO_PATH),
      );

      expect(res.status).toBe(202);

      const body = (await res.json()) as { accepted: boolean };
      expect(body.accepted).toBe(true);

      // isWorktreeOf should NOT have been called for the primary worktree
      expect(mockWorktreeService.isWorktreeOf).not.toHaveBeenCalled();
    });

    it('non-bare control (explicit): the repo root is the primary worktree and skips the ownership check', async () => {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({
        gitDir: `${repoPath}/.git`,
        bare: false,
      }));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(REPO_PATH),
      );

      expect(res.status).toBe(202);
      expect(mockWorktreeService.isWorktreeOf).not.toHaveBeenCalled();
    });

    it('bare: the bare directory is not a primary worktree -- it goes through the ownership check and is refused (400), never pulled', async () => {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({
        gitDir: repoPath,
        bare: true,
      }));
      // Mirrors the real service on a bare repository: the repo directory is not a worktree of itself.
      (mockWorktreeService.isWorktreeOf as ReturnType<typeof mock>)
        .mockImplementation((repoPath: string, worktreePath: string) => Promise.resolve(worktreePath !== repoPath));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(REPO_PATH),
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('Invalid worktree path for this repository');
      expect(mockWorktreeService.isWorktreeOf).toHaveBeenCalledWith(REPO_PATH, REPO_PATH, TEST_REPO.id);
      expect(mockGit.pullFastForward).not.toHaveBeenCalled();
    });

    it('bare: a linked worktree path still pulls (202)', async () => {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({
        gitDir: repoPath,
        bare: true,
      }));

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        pullRequest(WORKTREE_PATH),
      );

      expect(res.status).toBe(202);
    });

    it('should return 400 for missing worktreePath', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: 'task-1' }),
        },
      );

      expect(res.status).toBe(400);
    });

    it('should return 400 for empty worktreePath', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worktreePath: '   ', taskId: 'task-1' }),
        },
      );

      expect(res.status).toBe(400);
    });

    it('should return 400 for missing taskId', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worktreePath: WORKTREE_PATH }),
        },
      );

      expect(res.status).toBe(400);
    });

    it('should return 400 for empty taskId', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/pull`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worktreePath: WORKTREE_PATH, taskId: '' }),
        },
      );

      expect(res.status).toBe(400);
    });
  });

  // =========================================================================
  // DELETE /api/repositories/:id/worktrees/*
  // =========================================================================

  describe('DELETE /api/repositories/:id/worktrees/*', () => {
    const encodedPath = (wtPath: string) => encodeURIComponent(wtPath);

    it('should return 409 when deletion already in progress', async () => {
      _getDeletionsInProgress().add(WORKTREE_PATH);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
        { method: 'DELETE' },
      );

      expect(res.status).toBe(409);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Deletion already in progress');
    });

    it('should return 409 with a retry message, and keep the worktree, while a conversion holds one of its sessions', async () => {
      const db = await createDatabaseForTest();
      const jobQueue = new JobQueue(db);
      try {
        const sessionManager = await SessionManager.create({
          userMode: new SingleUserMode(createMockPtyFactory(40000).provider, {
            id: 'test-user-id',
            username: 'testuser',
            homeDir: '/home/testuser',
          }),
          pathExists: async () => true,
          sessionRepository: new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`),
          jobQueue,
          agentManager: await AgentManagerClass.create(new SqliteAgentRepository(db)),
          mcpTokenRegistry: new McpTokenRegistry(),
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
        });
        const session = await sessionManager.createSession({
          type: 'worktree',
          locationPath: WORKTREE_PATH,
          repositoryId: TEST_REPO.id,
          worktreeId: 'feature-branch',
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        expect(sessionManager.acquireSessionLifecycleLock(session.id)).toBe(true);
        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}?force=true`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Retry once that finishes');
        expect(mockWorktreeService.removeWorktree).not.toHaveBeenCalled();
        expect(sessionManager.getSession(session.id)).toBeDefined();
      } finally {
        await jobQueue.stop();
        await db.destroy();
      }
    });

    // `isPausing` stands for a pause held in flight; the lock acquire and the
    // route's mapping are the real ones. Failed on unmodified main (580daaa7):
    // the worktree was removed.
    it('should return 409 and keep the worktree while one of its sessions is pausing', async () => {
      const db = await createDatabaseForTest();
      const jobQueue = new JobQueue(db);
      try {
        const sessionManager = await SessionManager.create({
          userMode: new SingleUserMode(createMockPtyFactory(40000).provider, {
            id: 'test-user-id',
            username: 'testuser',
            homeDir: '/home/testuser',
          }),
          pathExists: async () => true,
          sessionRepository: new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`),
          jobQueue,
          agentManager: await AgentManagerClass.create(new SqliteAgentRepository(db)),
          mcpTokenRegistry: new McpTokenRegistry(),
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
        });
        const session = await sessionManager.createSession({
          type: 'worktree',
          locationPath: WORKTREE_PATH,
          repositoryId: TEST_REPO.id,
          worktreeId: 'feature-branch',
          agentId: CLAUDE_CODE_AGENT_ID,
        });
        spyOn(sessionManager, 'isPausing').mockReturnValue(true);
        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}?force=true`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe(`Session ${session.id} is pausing`);
        expect(mockWorktreeService.removeWorktree).not.toHaveBeenCalled();
        expect(sessionManager.getSession(session.id)).toBeDefined();
      } finally {
        await jobQueue.stop();
        await db.destroy();
      }
    });

    it('should return 409 when pull is in progress', async () => {
      _getPullsInProgress().add(WORKTREE_PATH);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
        { method: 'DELETE' },
      );

      expect(res.status).toBe(409);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Pull is in progress');
    });

    it('should return 400 for empty worktree path', async () => {
      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/`,
        { method: 'DELETE' },
      );

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('required');
    });

    it('(a) resolves the worktree owner and threads it to findOpenPullRequest, removeWorktree, and the cleanup command (Issue #1868)', async () => {
      // Before the #1868 fix, requestUsername was always authUser.username
      // regardless of who owns the worktree. resolveWorktreeOwnerUsername
      // resolving to 'shared1' here is what the fix must now forward to
      // every elevation point deleteWorktree touches -- this supersedes
      // the old Issue #885 pin, which only ever observed the requester
      // fallback because no test gave resolveWorktreeOwnerUsername a
      // non-null answer.
      const mockFindOpenPullRequest = mock<
        (branch: string, cwd: string, requestUsername: string | null) =>
          Promise<{ number: number; title: string } | null>
      >(async () => null);
      const mockRemoveWorktree = mock<
        (
          repoPath: string,
          path: string,
          force: boolean,
          requestUsername?: string | null,
        ) => Promise<{ success: boolean; error?: string }>
      >(async () => ({ success: true }));
      const mockExecuteHookCommand = mock<
        (
          command: string,
          worktreePath: string,
          vars: { worktreeNum: number; branch: string; repo: string },
          context: CallerCommandContext,
          requestUsername?: string | null,
        ) => Promise<HookCommandResult>
      >(async () => ({ success: true }));

      const repoWithCleanup: Repository = { ...TEST_REPO, cleanupCommand: 'echo cleanup' };
      const cleanupWorktree: Worktree = {
        path: WORKTREE_PATH,
        branch: 'feature-branch',
        isMain: false,
        repositoryId: TEST_REPO.id,
        index: 1,
      };

      const mockSessionManager = asSessionManager({
        getAllSessions: () => [],
        getAllPausedSessions: () => Promise.resolve([]),
        resolveWorktreeOwnerUsername: mock(() => Promise.resolve('shared1')),
        killSessionWorkers: mock(() => Promise.resolve()),
        deleteSession: mock(() => Promise.resolve(true)),
      });

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: asRepositoryManager({
            getRepository: () => repoWithCleanup,
          }),
          worktreeService: asWorktreeService({
            listWorktrees: mock(() => Promise.resolve({ worktrees: [cleanupWorktree], pathStatus: 'ok' as const })),
            isWorktreeOf: mock(() => Promise.resolve(true)),
            removeWorktree: mockRemoveWorktree,
            executeHookCommand: mockExecuteHookCommand,
            removeOrphanedWorktree: mock(() => Promise.resolve()),
          }),
          sessionManager: mockSessionManager,
          findOpenPullRequest: mockFindOpenPullRequest,
          broadcastToApp: () => {},
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
        { method: 'DELETE' },
      );

      expect(res.status).toBe(200);

      expect(mockFindOpenPullRequest).toHaveBeenCalledTimes(1);
      expect(mockFindOpenPullRequest.mock.calls[0]?.[2]).toBe('shared1');

      expect(mockRemoveWorktree).toHaveBeenCalledTimes(1);
      expect(mockRemoveWorktree.mock.calls[0]?.[3]).toBe('shared1');

      expect(mockExecuteHookCommand).toHaveBeenCalledTimes(1);
      expect(mockExecuteHookCommand.mock.calls[0]?.[4]).toBe('shared1');
    });

    it('(b) falls back to the requester when no session owns the path (Issue #1868)', async () => {
      const mockFindOpenPullRequest = mock<
        (branch: string, cwd: string, requestUsername: string | null) =>
          Promise<{ number: number; title: string } | null>
      >(async () => null);
      const mockRemoveWorktree = mock<
        (
          repoPath: string,
          path: string,
          force: boolean,
          requestUsername?: string | null,
        ) => Promise<{ success: boolean; error?: string }>
      >(async () => ({ success: true }));
      const mockExecuteHookCommand = mock<
        (
          command: string,
          worktreePath: string,
          vars: { worktreeNum: number; branch: string; repo: string },
          context: CallerCommandContext,
          requestUsername?: string | null,
        ) => Promise<HookCommandResult>
      >(async () => ({ success: true }));

      const repoWithCleanup: Repository = { ...TEST_REPO, cleanupCommand: 'echo cleanup' };
      const cleanupWorktree: Worktree = {
        path: WORKTREE_PATH,
        branch: 'feature-branch',
        isMain: false,
        repositoryId: TEST_REPO.id,
        index: 1,
      };

      const mockSessionManager = asSessionManager({
        getAllSessions: () => [],
        getAllPausedSessions: () => Promise.resolve([]),
        resolveWorktreeOwnerUsername: mock(() => Promise.resolve(null)),
        killSessionWorkers: mock(() => Promise.resolve()),
        deleteSession: mock(() => Promise.resolve(true)),
      });

      app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          repositoryManager: asRepositoryManager({
            getRepository: () => repoWithCleanup,
          }),
          worktreeService: asWorktreeService({
            listWorktrees: mock(() => Promise.resolve({ worktrees: [cleanupWorktree], pathStatus: 'ok' as const })),
            isWorktreeOf: mock(() => Promise.resolve(true)),
            removeWorktree: mockRemoveWorktree,
            executeHookCommand: mockExecuteHookCommand,
            removeOrphanedWorktree: mock(() => Promise.resolve()),
          }),
          sessionManager: mockSessionManager,
          findOpenPullRequest: mockFindOpenPullRequest,
          broadcastToApp: () => {},
        }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const res = await app.request(
        `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
        { method: 'DELETE' },
      );

      expect(res.status).toBe(200);

      expect(mockFindOpenPullRequest).toHaveBeenCalledTimes(1);
      expect(mockFindOpenPullRequest.mock.calls[0]?.[2]).toBe(TEST_AUTH_USER.username);

      expect(mockRemoveWorktree).toHaveBeenCalledTimes(1);
      expect(mockRemoveWorktree.mock.calls[0]?.[3]).toBe(TEST_AUTH_USER.username);

      expect(mockExecuteHookCommand).toHaveBeenCalledTimes(1);
      expect(mockExecuteHookCommand.mock.calls[0]?.[4]).toBe(TEST_AUTH_USER.username);
    });

    // =======================================================================
    // errorType -> HTTP status mapping (Issue #1295)
    // =======================================================================
    //
    // 'precheck-failed' (the check could not run) must map to 503, distinct
    // from 'open-pr' (the check ran and found something), which stays 409.
    // A 409 reads as "your request conflicts with state"; an infrastructure
    // failure is not that.
    describe('errorType -> HTTP status mapping (Issue #1295)', () => {
      it('maps "precheck-failed" to 503', async () => {
        const mockFindOpenPullRequest = mock<
          (branch: string, cwd: string, requestUsername: string | null) =>
            Promise<{ number: number; title: string } | null>
        >(async () => { throw new Error('gh: command not found'); });

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager: asSessionManager({
              getAllSessions: () => [],
              getAllPausedSessions: () => Promise.resolve([]),
              resolveWorktreeOwnerUsername: mock(() => Promise.resolve(null)),
            }),
            findOpenPullRequest: mockFindOpenPullRequest,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: string };
        expect(body.error).toMatch(/did not run/);
        expect(body.error).not.toContain('has open PR #');
      });

      it('maps "open-pr" to 409, distinct from "precheck-failed"', async () => {
        const mockFindOpenPullRequest = mock<
          (branch: string, cwd: string, requestUsername: string | null) =>
            Promise<{ number: number; title: string } | null>
        >(async () => ({ number: 99, title: 'Some PR' }));

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager: asSessionManager({
              getAllSessions: () => [],
              getAllPausedSessions: () => Promise.resolve([]),
              resolveWorktreeOwnerUsername: mock(() => Promise.resolve(null)),
            }),
            findOpenPullRequest: mockFindOpenPullRequest,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('open PR #99');
      });
    });

    // =======================================================================
    // Async mode (?async=true), driven through a real JobQueue (Issue #1327)
    // =======================================================================
    //
    // The route no longer processes anything in the background -- it just
    // enqueues a `worktree:delete` job and returns. `testJobQueue` is backed
    // by a standalone in-memory database and is NEVER `.start()`ed, so
    // enqueued jobs stay `pending`; tests drive the handler deterministically
    // via `driveEnqueuedWorktreeDeleteJob` instead of racing a background
    // timer (mirrors `repository-manager.test.ts`'s
    // `runLatestCleanupRepositoryJob` pattern).
    describe('async mode (?async=true) via job queue (Issue #1327)', () => {
      let testDb: Kysely<Database> | null = null;
      let testJobQueue: JobQueue | null = null;

      beforeEach(async () => {
        testDb = await createDatabaseForTest();
        testJobQueue = new JobQueue(testDb);
      });

      afterEach(async () => {
        if (testJobQueue) {
          await testJobQueue.stop();
          testJobQueue = null;
        }
        if (testDb) {
          await testDb.destroy();
          testDb = null;
        }
      });

      /**
       * Fetch the single enqueued `worktree:delete` job's payload and run it
       * through the REAL `registerWorktreeDeleteJobHandler` handler (not a
       * re-implementation), via a capture-only fake queue -- same harness
       * shape as `jobs/__tests__/handlers.test.ts` and
       * `repository-manager.test.ts`'s `runLatestCleanupRepositoryJob`.
       */
      async function driveEnqueuedWorktreeDeleteJob(
        sessionManager: SessionManager,
        broadcastToApp: (msg: AppServerMessage) => void,
      ): Promise<void> {
        const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
        expect(jobs.length).toBe(1);
        const payload = JSON.parse(jobs[0]!.payload) as WorktreeDeletePayload;

        const handlers = new Map<string, JobHandler<unknown>>();
        // JobQueue has a public constructor (unlike WorktreeService's / etc.
        // sibling classes), so this capture-only fake queue is a real
        // instance with `registerHandler` overridden -- no cast needed.
        const fakeQueue = new JobQueue(testDb!);
        fakeQueue.registerHandler = <T>(type: JobType, handler: JobHandler<T>) => {
          handlers.set(type, handler as JobHandler<unknown>);
        };

        registerWorktreeDeleteJobHandler(fakeQueue, {
          deletionDeps: {
            worktreeService: mockWorktreeService,
            sessionManager,
            repositoryManager: mockRepositoryManager,
            findOpenPullRequest: async () => null,
            getCurrentBranch: async () => 'feature-branch',
          },
          broadcastToApp,
        });

        const handler = handlers.get('worktree:delete')!;
        await handler(payload);
      }

      it('should return 409 when deletion already in progress and must not enqueue a job', async () => {
        _getDeletionsInProgress().add(WORKTREE_PATH);

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            jobQueue: testJobQueue!,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}?async=true`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(409);
        const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
        expect(jobs.length).toBe(0);
      });

      it('should return 409 when pull is in progress and must not enqueue a job', async () => {
        _getPullsInProgress().add(WORKTREE_PATH);

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            jobQueue: testJobQueue!,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}?async=true`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(409);
        const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
        expect(jobs.length).toBe(0);
      });

      it('should broadcast worktree-deletion-completed with empty sessionIds when repository is unregistered (orphan async path, refs #815, #1327)', async () => {
        // Refs #815. When the repository row is missing from the in-memory
        // registry (e.g., the primary repo dir was deleted out-of-band so
        // RepositoryManager.initialize() skipped it), the worktree has lost
        // its anchor. The deletion service routes into git-less orphan
        // cleanup and the handler must emit a SUCCESS broadcast — not
        // failure — with the worktree's session IDs (here: [] because no
        // sessions were registered against this orphaned worktree).
        const broadcasts: AppServerMessage[] = [];

        const mockSessionManager = asSessionManager({
          getAllSessions: () => [],
          getAllPausedSessions: () => Promise.resolve([]),
          // No owning session for this orphaned path -> falls back to
          // authUser.username ('testuser'), matching this test's existing
          // removeOrphanedWorktree assertion below (Issue #1868).
          resolveWorktreeOwnerUsername: mock(() => Promise.resolve(null)),
          killSessionWorkers: mock(() => Promise.resolve()),
          deleteSession: mock(() => Promise.resolve(true)),
        });

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager: mockSessionManager,
            jobQueue: testJobQueue!,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const unknownRepoId = 'non-existent-repo-id';
        const res = await app.request(
          `/api/repositories/${unknownRepoId}/worktrees/${encodedPath(WORKTREE_PATH)}?async=true`,
          { method: 'DELETE' },
        );

        // Async path returns 202 immediately with the server-generated jobId.
        expect(res.status).toBe(202);
        const body = (await res.json()) as { accepted: boolean; jobId: string };
        expect(body.accepted).toBe(true);
        expect(typeof body.jobId).toBe('string');
        expect(body.jobId.length).toBeGreaterThan(0);

        // The job was enqueued with maxAttempts: 1 -- deletion must not be
        // silently retried.
        const job = await testJobQueue!.getJob(body.jobId);
        expect(job).not.toBeNull();
        expect(job!.type).toBe('worktree:delete');
        expect(job!.max_attempts).toBe(1);
        expect(job!.status).toBe('pending');

        // Nothing has run yet -- testJobQueue is never started. Drive the
        // handler deterministically.
        await driveEnqueuedWorktreeDeleteJob(mockSessionManager, (msg) => broadcasts.push(msg));

        const completedBroadcasts = broadcasts.filter(
          (b): b is Extract<AppServerMessage, { type: 'worktree-deletion-completed' }> =>
            b.type === 'worktree-deletion-completed' && b.taskId === body.jobId,
        );
        expect(completedBroadcasts.length).toBe(1);
        expect(completedBroadcasts[0].sessionIds).toEqual([]);

        // No failure should be emitted for the orphan path.
        const failedBroadcasts = broadcasts.filter(
          (b) => b.type === 'worktree-deletion-failed' && b.taskId === body.jobId,
        );
        expect(failedBroadcasts.length).toBe(0);

        // The git-less helper must be the one that ran (not the git-bound
        // removeWorktree). The payload threads `authUser.username`
        // ('testuser' in the test fixture) down to the helper for Issue
        // #882 multi-user elevation. In single-user mode `runAsUser`
        // ignores the value, but the payload still carries it -- this
        // assertion is the boundary test that proves the enqueue closes
        // the threading gap end-to-end.
        expect(mockWorktreeService.removeOrphanedWorktree).toHaveBeenCalledWith(WORKTREE_PATH, 'testuser');
        expect(mockWorktreeService.removeWorktree).not.toHaveBeenCalled();
      });

      it('(c) enqueues the resolved owner identity, not the requester, in the job payload (Issue #1868)', async () => {
        // The route resolves requestUsername ONCE, before the async/sync
        // split, so the owner identity must already be the value captured
        // in the enqueued payload -- the job handler itself needs no
        // change for this.
        const mockSessionManager = asSessionManager({
          getAllSessions: () => [],
          getAllPausedSessions: () => Promise.resolve([]),
          resolveWorktreeOwnerUsername: mock(() => Promise.resolve('shared1')),
        });

        app = new Hono<AppBindings>();
        app.use('*', async (c, next) => {
          c.set('appContext', asAppContext({
            repositoryManager: mockRepositoryManager,
            worktreeService: mockWorktreeService,
            sessionManager: mockSessionManager,
            jobQueue: testJobQueue!,
          }));
          await next();
        });
        app.onError(onApiError);
        app.route('/api', api);

        const res = await app.request(
          `/api/repositories/${TEST_REPO.id}/worktrees/${encodedPath(WORKTREE_PATH)}?async=true`,
          { method: 'DELETE' },
        );

        expect(res.status).toBe(202);
        const body = (await res.json()) as { accepted: boolean; jobId: string };

        const jobs = await testJobQueue!.getJobs({ type: 'worktree:delete' });
        expect(jobs.length).toBe(1);
        const payload = JSON.parse(jobs[0]!.payload) as WorktreeDeletePayload;
        expect(payload.jobId).toBe(body.jobId);
        expect(payload.requestUsername).toBe('shared1');
      });
    });
  });
});
