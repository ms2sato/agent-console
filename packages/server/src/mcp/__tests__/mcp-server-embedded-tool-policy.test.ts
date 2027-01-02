/**
 * End-to-end tests for Issue #2368's final-state embedded tool policy:
 * `run_process` / `write_process_response` / `kill_process` /
 * `list_processes` / `create_conditional_wakeup` / `update_repository`, over
 * the REAL `createMcpApp` handler chain (real MCP JSON-RPC transport via
 * `callTool` / raw `tools/list` requests).
 *
 * History: Issue #2324 (Layer 1) unconditionally blocked all six tools for
 * every non-Orchestrator embedded caller, exempting only a repository's
 * designated Orchestrator. The owner's final-state decision for the Layer 2
 * sandbox work (2026-12-04; `docs/design/embedded-agent-os-sandbox.md`'s
 * "Final-state principle" section) removed that block and its exemption:
 * being the Orchestrator is a job role, not an access boundary, and no tool
 * is blocked because the sandbox is off. This file now asserts:
 *
 * (a) tokenless (a terminal agent, or any caller under the harness's
 *     `mcpAuthMode: 'off'` presenting no bearer token) -- unaffected.
 * (b) a verified embedded caller (a minted bearer token), designated
 *     Orchestrator or not -- ordinary authorization only, no longer refused.
 * (d) a verified TERMINAL-agent (PTY) caller -- unaffected, as (a).
 *
 * `run_process`'s embedded-caller branch is additionally covered for
 * Issue #2368's Code change B: the permission-check gap the #2324 block's
 * removal would otherwise open. `bashRules` for an embedded caller is now
 * read from the SAME cached `EmbeddedAgentSandboxResolution` that already
 * supplies `context.sandboxConfig` (set once at worker activation; spied
 * directly here via the same public accessor the handler reads, rather than
 * waiting on a real embedded-agent activation).
 *
 * Modeled on `orchestrator-session-designation.test.ts` (real
 * `SqliteSessionRepository` / `SqliteRepositoryRepository`, needed for the
 * `repository_orchestrator_sessions.session_id` FK) and
 * `mcp-self-identity-tools.test.ts` (token minting + `Authorization` header
 * pattern, `mcpAuthMode: 'off'` so tokenless and tokened calls coexist in
 * the same harness).
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { sandboxSettingsFinding, SandboxSettingsError, type EmbeddedAgentSandboxResolution } from '@agent-console/shared';
import { Hono } from 'hono';
import * as os from 'os';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SessionManager } from '../../services/session-manager.js';
import { RepositoryManager } from '../../services/repository-manager.js';
import { AgentManager } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteRepositoryRepository } from '../../repositories/sqlite-repository-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SqliteArtifactRepository } from '../../repositories/sqlite-artifact-repository.js';
import { SqliteBookmarkRepository } from '../../repositories/sqlite-bookmark-repository.js';
import { WorktreeService } from '../../services/worktree-service.js';
import { TimerManager } from '../../services/timer-manager.js';
import { ConditionalWakeupManager } from '../../services/conditional-wakeup-manager.js';
import { InteractiveProcessManager } from '../../services/interactive-process-manager.js';
import { AnnotationService } from '../../services/annotation-service.js';
import { InterSessionMessageService } from '../../services/inter-session-message-service.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { EmbeddedAgentManager } from '../../services/embedded-agent-manager.js';
import { SqliteEmbeddedAgentRepository } from '../../repositories/sqlite-embedded-agent-repository.js';
import { createMcpApp, type McpDependencies } from '../mcp-server.js';
import { McpTokenRegistry } from '../mcp-auth.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { createWorktreeWithSession } from '../../services/worktree-creation-service.js';
import { deleteWorktree } from '../../services/worktree-deletion-service.js';
import {
  initializeMcp,
  callTool,
  parseToolResult,
  DEFAULT_RESOLVE_EMBEDDED_SANDBOX_CONFIG,
} from './mcp-protocol-test-helpers.js';
import { resolveAsrtWrapMaterials } from '../../services/caller-command-execution.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { CLAUDE_SDK_AGENT_ID } from '../../services/embedded-agent-manager.js';

const TEST_CONFIG_DIR = '/test/config-2368-embedded-tool-policy';
const TEST_REPO_PATH = '/test/repo-2368';
const TEST_REPO_ID = 'repo-2368';

const FORMERLY_BLOCKED_TOOL_NAMES = [
  'run_process',
  'write_process_response',
  'kill_process',
  'list_processes',
  'create_conditional_wakeup',
  'update_repository',
] as const;

// Shortened from the production default (5000ms) so "cat"/"echo" commands
// settle their inline-vs-still-running branch quickly in test.
const INLINE_WINDOW_MS = 300;

// `DEFAULT_RESOLVE_EMBEDDED_SANDBOX_CONFIG` (imported above) is this file's
// default for every test that does not explicitly override
// `resolveEmbeddedAgentSandboxConfigFn` below -- see its own doc comment in
// `mcp-protocol-test-helpers.ts` for why this file in particular needs it:
// every test here targets an embedded-agent-type worker (via
// `createWorktreeCaller`), and most of them don't care about
// bashRules/sandboxConfig at all.

describe('embedded tool policy final state (Issue #2368)', () => {
  const ptyFactory = createMockPtyFactory();
  let app: Hono;
  let sessionManager: SessionManager;
  let repositoryManager: RepositoryManager;
  let agentManager: AgentManager;
  let userRepository: SqliteUserRepository;
  let artifactRepository: SqliteArtifactRepository;
  let bookmarkRepository: SqliteBookmarkRepository;
  let testJobQueue: JobQueue;
  let mcpSessionId: string;
  let nextId: number;
  let worktreeService: WorktreeService;
  let agentDirectory: AgentDirectory;
  let interactiveProcessManager: InteractiveProcessManager;
  let conditionalWakeupManager: ConditionalWakeupManager;
  let registry: McpTokenRegistry;
  let osUidCounter = 50000;

  async function mountMcpApp(
    resolveEmbeddedAgentSandboxConfigFn?: McpDependencies['resolveEmbeddedAgentSandboxConfigFn'],
  ): Promise<void> {
    registry = new McpTokenRegistry();
    interactiveProcessManager = new InteractiveProcessManager(
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      INLINE_WINDOW_MS,
    );
    // Wired with `sessionManager`/`repositoryManager`/`userRepository`, same
    // as `app-context.ts`'s real construction -- Issue #2376's
    // creation-time refusal check in `create_conditional_wakeup` calls
    // THIS manager's own `resolveCallerContext`, which resolves to the
    // conservative "no policy" placeholder when either is absent. The SAME
    // `resolveEmbeddedAgentSandboxConfigFn` override this function already
    // accepts for `run_process`'s null-cache fresh-resolve path is also
    // threaded into the manager's own constructor, mirroring production
    // (both ultimately default to the same real resolver). Every pre-#2376
    // test in this file's `create_conditional_wakeup` describe targets
    // `createWorktreeCaller`'s session, whose settings resolve to
    // empty/absent via the default fixture (no deny/ask rule matches
    // `'true'`), so this wiring does not change their outcome.
    conditionalWakeupManager = new ConditionalWakeupManager(
      async () => 'delivered',
      undefined,
      sessionManager,
      repositoryManager,
      userRepository,
      resolveEmbeddedAgentSandboxConfigFn ?? DEFAULT_RESOLVE_EMBEDDED_SANDBOX_CONFIG,
    );
    const mcpApp = createMcpApp({
      isManagedSession: () => false,
      sessionManager,
      repositoryManager,
      agentManager,
      agentDirectory,
      timerManager: new TimerManager(() => {}),
      conditionalWakeupManager,
      interactiveProcessManager,
      worktreeService,
      annotationService: new AnnotationService(),
      interSessionMessageService: new InterSessionMessageService(),
      suggestSessionMetadata: async () => ({ branch: 'unused', title: 'unused' }),
      createWorktreeWithSession,
      deleteWorktree,
      userRepository,
      artifactRepository,
      bookmarkRepository,
      broadcastToApp: () => {},
      findOpenPullRequest: async () => null,
      fetchPullRequestUrl: async () => null,
      mcpAuthMode: 'off',
      mcpTokenRegistry: registry,
      resolveEmbeddedAgentSandboxConfigFn: resolveEmbeddedAgentSandboxConfigFn ?? DEFAULT_RESOLVE_EMBEDDED_SANDBOX_CONFIG,
    });
    app = new Hono();
    app.route('', mcpApp);
    mcpSessionId = await initializeMcp(app);
  }

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      [TEST_CONFIG_DIR]: null,
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');
    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();

    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    const embeddedAgentManager = await EmbeddedAgentManager.create(new SqliteEmbeddedAgentRepository(db));
    userRepository = new SqliteUserRepository(db);
    artifactRepository = new SqliteArtifactRepository(db);
    bookmarkRepository = new SqliteBookmarkRepository(db);

    // Real DB-backed session repository: the designation fixtures below
    // need a real `repository_orchestrator_sessions` FK row (migration
    // v41), same rationale as orchestrator-session-designation.test.ts.
    const sessionRepository = new SqliteSessionRepository(db);
    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager,
      embeddedAgentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      annotationService: new AnnotationService(),
      userRepository,
      repositoryLookup: repositoryLookupFromSlug(async (id: string) => repositoryManager?.getRepositorySlug(id)),
      repositoryEnvLookup: {
        getRepositoryInfo: (id: string) => {
          const r = repositoryManager?.getRepository(id);
          return r ? { name: r.name, path: r.path, envVars: r.envVars } : undefined;
        },
        getWorktreeIndexNumber: async () => 0,
      },
    });

    const sqliteRepoRepo = new SqliteRepositoryRepository(db);
    await sqliteRepoRepo.save({
      id: TEST_REPO_ID,
      name: 'test-repo',
      path: TEST_REPO_PATH,
      createdAt: new Date().toISOString(),
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    });
    repositoryManager = await RepositoryManager.create({ repository: sqliteRepoRepo, jobQueue: testJobQueue });

    worktreeService = new WorktreeService({ db });
    agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: embeddedAgentManager });

    await mountMcpApp();
    nextId = 10;
  });

  afterEach(async () => {
    interactiveProcessManager.disposeAll();
    await conditionalWakeupManager.disposeAll();
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  function authHeader(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  function nextOsUid(): number {
    return osUidCounter++;
  }

  /**
   * A worktree session whose initial worker is an `embedded-agent` worker
   * (`CLAUDE_SDK_AGENT_ID`, a built-in definition, never activated by this
   * file), owned by a fresh user. This is the "embedded caller" shape the
   * old policy gated on -- CodeRabbit's finding on the first version of
   * #2324 was that a verified caller was treated as "embedded" whenever a
   * bearer token was presented, regardless of the caller's own worker TYPE;
   * see `createTerminalWorktreeCaller` below for the sibling fixture that
   * proves a verified TERMINAL-agent worker is unaffected.
   */
  async function createWorktreeCaller(username: string): Promise<{ sessionId: string; workerId: string; userId: string }> {
    const owner = await userRepository.upsertByOsUid(nextOsUid(), username, `/home/${username}`);
    const session = await sessionManager.createSession(
      { type: 'worktree', locationPath: os.tmpdir(), repositoryId: TEST_REPO_ID, worktreeId: `wt-${username}-${Date.now()}`, embeddedAgentId: CLAUDE_SDK_AGENT_ID },
      { createdBy: owner.id },
    );
    const workerId = session.workers.find((w) => w.type === 'embedded-agent')!.id;
    return { sessionId: session.id, workerId, userId: owner.id };
  }

  /**
   * A worktree session whose initial worker is an ordinary `agent`
   * (terminal, PTY-backed) worker, owned by a fresh user. In real
   * multi-user deployments this worker kind ALSO gets minted an MCP
   * bearer token (Phase 4 of MCP caller identity, `WorkerManager`'s PTY-
   * activation mint path) -- so a verified caller whose own worker is this
   * type must be unaffected by anything that gates on the EMBEDDED caller
   * kind specifically.
   */
  async function createTerminalWorktreeCaller(username: string): Promise<{ sessionId: string; workerId: string; userId: string }> {
    const owner = await userRepository.upsertByOsUid(nextOsUid(), username, `/home/${username}`);
    const session = await sessionManager.createSession(
      { type: 'worktree', locationPath: os.tmpdir(), repositoryId: TEST_REPO_ID, worktreeId: `wt-${username}-${Date.now()}`, agentId: 'claude-code' },
      { createdBy: owner.id },
    );
    const workerId = session.workers.find((w) => w.type === 'agent')!.id;
    return { sessionId: session.id, workerId, userId: owner.id };
  }

  function mintToken(ids: { sessionId: string; workerId: string; userId: string }): string {
    return registry.mint({ sessionId: ids.sessionId, workerId: ids.workerId, userId: ids.userId });
  }

  /**
   * Records the `context` each `run_process` call hands to the gateway.
   * Install after any `mountMcpApp` remount, which replaces the manager.
   *
   * Measured reach of the `sandboxConfig` assertions in this block:
   * passing the cached value (null on a cache miss) to the gateway fails
   * (h), (h2), (i), (j), (k) and (l); leaving it null only when the resolver
   * throws fails (i) and (l).
   */
  function spyOnGatewayContext() {
    const spy = spyOn(interactiveProcessManager, 'runProcess');
    return { spy, context: () => spy.mock.calls.at(-1)?.[0].context };
  }

  /** Raw `tools/list` JSON-RPC call, returning the advertised tool names. */
  async function listToolNames(extraHeaders?: Record<string, string>): Promise<string[]> {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessionId,
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
    });
    const body = (await res.json()) as { result?: { tools?: Array<{ name: string }> } };
    return (body.result?.tools ?? []).map((t) => t.name);
  }

  describe('run_process', () => {
    it('(a) tokenless: succeeds (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-run');
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello', sessionId, workerId }, nextId++);
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
    });

    it('(b) embedded, NOT designated Orchestrator: succeeds -- ordinary authorization only (no block)', async () => {
      const caller = await createWorktreeCaller('non-orch-run');
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
    });

    // Issue #2368 Code change B: the embedded-caller branch used to leave
    // `context.bashRules` `null`, so a `Bash(...)` deny/ask rule in the
    // embedded caller's own resolved settings never reached
    // `checkBashPermission`. It now reads the SAME cached
    // `EmbeddedAgentSandboxResolution` that already supplies
    // `context.sandboxConfig` (set once at worker activation; spied
    // directly here via the same public accessor the handler reads).
    it('(f) embedded caller with a cached resolution carrying a matching DENY rule: run_process is blocked (polarity: fails with change B reverted)', async () => {
      const caller = await createWorktreeCaller('deny-run');
      const token = mintToken(caller);
      const cachedResolution: EmbeddedAgentSandboxResolution = {
        status: 'resolved',
        config: {
          enabled: false,
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          network: { allowedDomains: [], deniedDomains: [] },
          // A trailing bare `*` (not `:*`) -- `:*` is Claude Code's own
          // "starts with" shorthand, which requires a SPACE after the
          // prefix (or nothing at all) and would NOT match a colon
          // immediately followed by text (`bash-permission-matcher.ts`'s
          // `compilePattern`'s header comment).
          bashRules: { deny: ['echo DENY_MARKER*'], allow: [], ask: [] },
        },
      };
      const resolutionSpy = spyOn(sessionManager, 'getEmbeddedAgentSandboxResolution').mockImplementation(
        (workerId: string) => (workerId === caller.workerId ? cachedResolution : null),
      );
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'run_process',
          { command: 'echo DENY_MARKER:x' },
          nextId++,
          authHeader(token),
        );
        expect(response.error).toBeUndefined();
        // BashPermissionDeniedError is caught and returned as a structured
        // tool result, not an MCP-protocol error -- see `run_process`'s
        // catch block in mcp-server.ts.
        expect(response.result?.isError).toBeUndefined();
        expect(parseToolResult(response)).toMatchObject({
          success: false,
          error: expect.stringContaining('Bash permission rule'),
        });
      } finally {
        resolutionSpy.mockRestore();
      }
    });

    it('(g) embedded caller with a cached resolution carrying a matching ASK rule: run_process is blocked the same way as deny', async () => {
      const caller = await createWorktreeCaller('ask-run');
      const token = mintToken(caller);
      const cachedResolution: EmbeddedAgentSandboxResolution = {
        status: 'resolved',
        config: {
          enabled: false,
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          network: { allowedDomains: [], deniedDomains: [] },
          bashRules: { deny: [], allow: [], ask: ['echo ASK_MARKER*'] },
        },
      };
      const resolutionSpy = spyOn(sessionManager, 'getEmbeddedAgentSandboxResolution').mockImplementation(
        (workerId: string) => (workerId === caller.workerId ? cachedResolution : null),
      );
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'run_process',
          { command: 'echo ASK_MARKER:x' },
          nextId++,
          authHeader(token),
        );
        expect(response.error).toBeUndefined();
        expect(response.result?.isError).toBeUndefined();
        expect(parseToolResult(response)).toMatchObject({
          success: false,
          error: expect.stringContaining('Bash permission rule'),
        });
      } finally {
        resolutionSpy.mockRestore();
      }
    });

    // A CACHED resolution whose own status is 'unresolved' (the settings
    // read failed at worker activation, not at this call) must refuse the
    // same way as (f)/(g)'s matching deny/ask rule -- the cached status is
    // read verbatim, with no fresh resolve attempted (that fresh-resolve
    // path only applies to the NO-cache case below).
    it("(f2) embedded caller with a cached 'unresolved' resolution: run_process refuses the call", async () => {
      const caller = await createWorktreeCaller('cached-unresolved-run');
      const token = mintToken(caller);
      const cachedResolution: EmbeddedAgentSandboxResolution = {
        status: 'unresolved',
        reason: 'simulated settings read failure (cached)',
      };
      const resolutionSpy = spyOn(sessionManager, 'getEmbeddedAgentSandboxResolution').mockImplementation(
        (workerId: string) => (workerId === caller.workerId ? cachedResolution : null),
      );
      try {
        const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
        expect(response.error).toBeUndefined();
        expect(response.result?.isError).toBeUndefined();
        const data = parseToolResult(response) as { success: boolean; error: string };
        expect(data.success).toBe(false);
        expect(data.error).toContain('Bash permission policy could not be resolved');
        expect(data.error).not.toContain('simulated settings read failure (cached)');
      } finally {
        resolutionSpy.mockRestore();
      }
    });

    // Issue #2370: a NULL cache (never activated / idle-evicted / in its
    // exit-teardown window) is genuinely UNKNOWN, not "unreadable" -- the
    // handler attempts a FRESH, per-call resolve via the same
    // `resolveEmbeddedAgentSandboxConfigFn` seam the terminal-agent branch
    // uses, then applies the identical resolved/unresolved split to THAT
    // result. The old behavior (null cache -> hardcoded empty rules,
    // never calling the resolver at all) no longer exists; it is replaced
    // by these two cases plus (f)/(g) above (cache present).
    it('(h) embedded caller with NO cached resolution, fresh resolve succeeds (absent settings): succeeds, using the SAME resolver the null cache triggers', async () => {
      // Remount BEFORE creating the caller / minting its token: mountMcpApp
      // creates a fresh McpTokenRegistry each call, so a token minted
      // before this remount would not verify against the new app.
      await mountMcpApp(async () => ({
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      }));
      const caller = await createWorktreeCaller('unresolved-run');
      const token = mintToken(caller);
      const gateway = spyOnGatewayContext();
      // No `getEmbeddedAgentSandboxResolution` spy installed: it returns
      // `null`, exactly as the real never-activated worker in this fixture.
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
      expect(gateway.context()?.sandboxConfig).toMatchObject({ status: 'resolved', config: { enabled: false } });
    });

    // NO cache, fresh resolve SUCCEEDS but the resolved rules carry a REAL
    // deny rule (not merely empty/absent settings, as in (h) above) --
    // `run_process` must be blocked by it, exactly as a CACHED resolved
    // deny rule is in (f).
    it('(h2) embedded caller with NO cached resolution, fresh resolve succeeds with a REAL deny rule: run_process is blocked', async () => {
      // Same remount-before-mint ordering as (h)/(i).
      await mountMcpApp(async () => ({
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: ['echo NULLCACHE_DENY_MARKER*'], allow: [], ask: [] },
      }));
      const caller = await createWorktreeCaller('nullcache-deny-run');
      const token = mintToken(caller);
      const gateway = spyOnGatewayContext();
      const response = await callTool(
        app,
        mcpSessionId,
        'run_process',
        { command: 'echo NULLCACHE_DENY_MARKER:x' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({
        success: false,
        error: expect.stringContaining('Bash permission rule'),
      });
      expect(gateway.context()?.sandboxConfig).toMatchObject({
        status: 'resolved',
        config: { bashRules: { deny: ['echo NULLCACHE_DENY_MARKER*'] } },
      });
    });

    // Polarity (verified by temporarily reverting mcp-server.ts's
    // three-way `embeddedBashRules` computation -- the
    // `else { try { ... } catch { embeddedBashRules = 'unresolved'; } }`
    // branch -- to a bare `embeddedBashRules = { deny: [], ask: [], allow:
    // [] };` with no resolver call: under that reversion this test's
    // command succeeds instead of being refused, which is exactly the old
    // fail-open-on-null-cache behavior this case replaces). Reverted,
    // confirmed red, and restored byte-for-byte (`git diff --stat`
    // clean) -- see this file's final report.
    it("(i) embedded caller with NO cached resolution, fresh resolve throws: refuses the call (polarity: fails -- i.e. would succeed -- if the null-cache fresh-resolve path is reverted to its old empty-rules default)", async () => {
      // Same remount-before-mint ordering as (h) above.
      await mountMcpApp(async () => {
        throw new Error('simulated unreadable settings for embedded null-cache case');
      });
      const caller = await createWorktreeCaller('unresolved-throws-run');
      const token = mintToken(caller);
      const gateway = spyOnGatewayContext();
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { success: boolean; error: string };
      expect(data.success).toBe(false);
      expect(data.error).toContain('Bash permission policy could not be resolved');
      expect(data.error).not.toContain('simulated unreadable settings for embedded null-cache case');
      expect(gateway.context()?.sandboxConfig).toEqual({
        status: 'unresolved',
        reason: 'simulated unreadable settings for embedded null-cache case',
      });
    });

    it('(j) embedded caller with NO cached resolution, settings enable the sandbox: the gateway receives the resolved, enabled sandbox', async () => {
      const config = {
        enabled: true,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      };
      await mountMcpApp(async () => config);
      const caller = await createWorktreeCaller('nullcache-sandbox-on-run');
      const token = mintToken(caller);
      // Stops at the gateway's entry: an enabled sandbox would otherwise
      // prepare a real OS-level wrap, which depends on the host.
      const spy = spyOn(interactiveProcessManager, 'runProcess').mockRejectedValue(new Error('stopped at gateway'));

      await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].context.sandboxConfig).toEqual({ status: 'resolved', config });
    });

    it('(k) embedded caller with NO cached resolution, settings disable the sandbox: resolved and not enabled, the command runs unwrapped', async () => {
      const config = {
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      };
      await mountMcpApp(async () => config);
      const caller = await createWorktreeCaller('nullcache-sandbox-off-run');
      const token = mintToken(caller);
      const gateway = spyOnGatewayContext();

      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));

      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
      const context = gateway.context()!;
      expect(context.sandboxConfig).toEqual({ status: 'resolved', config });
      expect(await resolveAsrtWrapMaterials({ username: null, cwd: os.tmpdir() }, context)).toBeNull();
    });

    it('(l) embedded caller with NO cached resolution, the resolver throws: rules and sandbox are both unresolved and nothing is spawned', async () => {
      await mountMcpApp(async () => {
        throw new Error('simulated resolver failure');
      });
      const caller = await createWorktreeCaller('nullcache-throws-both-run');
      const token = mintToken(caller);
      const gateway = spyOnGatewayContext();

      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));

      expect(parseToolResult(response)).toMatchObject({
        success: false,
        error: expect.stringContaining('Bash permission policy could not be resolved'),
      });
      expect(gateway.context()).toMatchObject({
        bashRules: 'unresolved',
        sandboxConfig: { status: 'unresolved', reason: 'simulated resolver failure' },
      });
      expect(interactiveProcessManager.listProcesses(caller.sessionId)).toEqual([]);
    });

    it('(m) tokenless caller, embedded target: the target settings are resolved and its deny rule applies', async () => {
      const config = {
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: ['echo TOKENLESS_EMBEDDED_DENY'], allow: [], ask: [] },
      };
      await mountMcpApp(async () => config);
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-embedded-target');
      const gateway = spyOnGatewayContext();

      const response = await callTool(
        app,
        mcpSessionId,
        'run_process',
        { command: 'echo TOKENLESS_EMBEDDED_DENY', sessionId, workerId },
        nextId++,
      );

      expect(parseToolResult(response)).toMatchObject({
        success: false,
        error: expect.stringContaining('Bash permission rule'),
      });
      expect(gateway.context()).toMatchObject({
        callerKind: 'embedded-agent',
        callerVerified: false,
        sandboxConfig: { status: 'resolved', config },
      });
    });

    it('(n) only a verified token makes the call a designated Orchestrator call', async () => {
      const caller = await createWorktreeCaller('designated-run');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const gateway = spyOnGatewayContext();
      const args = { command: 'echo hello', sessionId: caller.sessionId, workerId: caller.workerId };

      await callTool(app, mcpSessionId, 'run_process', args, nextId++);
      expect(gateway.context()).toMatchObject({ callerVerified: false, isDesignatedOrchestrator: false });

      await callTool(app, mcpSessionId, 'run_process', args, nextId++, authHeader(mintToken(caller)));
      expect(gateway.context()).toMatchObject({ callerVerified: true, isDesignatedOrchestrator: true });
    });
  });

  describe('the settings refusal text (Issue #2440)', () => {
    const finding = sandboxSettingsFinding('blocks', {
      file: '/repo/.claude/settings.json',
      layer: 'project',
      problem: 'p',
      entry: 'WebFetch(*)',
      fix: 'Write it right.',
    });
    const TEXT =
      'Refused: /repo/.claude/settings.json cannot be applied (Every command of this user is refused: WebFetch(*)). Fix: Write it right.';
    const failingResolver = async () => {
      throw new SandboxSettingsError([finding]);
    };
    const runProcessData = async (token: string) =>
      parseToolResult(
        await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token)),
      ) as { success: boolean; error: string };

    it('run_process, embedded target with no cached resolution', async () => {
      await mountMcpApp(failingResolver);
      const caller = await createWorktreeCaller('refusal-text-fresh');
      expect(await runProcessData(mintToken(caller))).toMatchObject({ success: false, error: TEXT });
    });

    it('run_process, embedded target with a cached unresolved resolution', async () => {
      const caller = await createWorktreeCaller('refusal-text-cached');
      const resolutionSpy = spyOn(sessionManager, 'getEmbeddedAgentSandboxResolution').mockImplementation(() => ({
        status: 'unresolved',
        reason: 'r',
        findings: [finding],
      }));
      try {
        expect(await runProcessData(mintToken(caller))).toMatchObject({ success: false, error: TEXT });
      } finally {
        resolutionSpy.mockRestore();
      }
    });

    it('create_conditional_wakeup refuses at creation with the same text', async () => {
      await mountMcpApp(failingResolver);
      const caller = await createWorktreeCaller('refusal-text-wakeup');
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
        authHeader(mintToken(caller)),
      );
      expect(parseToolResult(response)).toMatchObject({ success: false, error: TEXT });
    });
  });

  describe('write_process_response / kill_process / list_processes', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-write');
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat', sessionId, workerId }, nextId++);
      const { processId } = parseToolResult(started) as { processId: string };

      const write = await callTool(app, mcpSessionId, 'write_process_response', { processId, content: 'hi' }, nextId++);
      expect(write.error).toBeUndefined();
      expect(write.result?.isError).toBeUndefined();
      expect(parseToolResult(write)).toMatchObject({ written: true, processId });

      const kill = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++);
      expect(kill.error).toBeUndefined();
      expect(kill.result?.isError).toBeUndefined();
      expect(parseToolResult(kill)).toMatchObject({ killed: true });
    });

    it('(b) embedded, NOT designated Orchestrator: succeeds for its own process -- ordinary authorization only (no block)', async () => {
      const caller = await createWorktreeCaller('non-orch-write');
      const token = mintToken(caller);
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat' }, nextId++, authHeader(token));
      const { processId } = parseToolResult(started) as { processId: string };

      const write = await callTool(app, mcpSessionId, 'write_process_response', { processId, content: 'hi' }, nextId++, authHeader(token));
      expect(write.error).toBeUndefined();
      expect(write.result?.isError).toBeUndefined();
      expect(parseToolResult(write)).toMatchObject({ written: true, processId });

      const list = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++, authHeader(token));
      expect(list.error).toBeUndefined();
      expect(list.result?.isError).toBeUndefined();
      const listData = parseToolResult(list) as { processes?: unknown };
      expect(listData.processes).toContainEqual(expect.objectContaining({ id: processId }));

      const kill = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++, authHeader(token));
      expect(kill.error).toBeUndefined();
      expect(kill.result?.isError).toBeUndefined();
      expect(parseToolResult(kill)).toMatchObject({ killed: true });
    });

    // Issue #2368 owner decision 4 (Team trust): "No 'caller's own processes
    // only' restriction is added." An embedded caller must be able to
    // write/kill/list a process started by a DIFFERENT session.
    it('(i) no ownership restriction: an embedded caller operates a process another session started', async () => {
      const starter = await createWorktreeCaller('process-starter');
      const starterToken = mintToken(starter);
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat' }, nextId++, authHeader(starterToken));
      const { processId } = parseToolResult(started) as { processId: string };

      const otherCaller = await createWorktreeCaller('process-other-caller');
      const otherToken = mintToken(otherCaller);

      const list = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++, authHeader(otherToken));
      expect(list.error).toBeUndefined();
      expect(list.result?.isError).toBeUndefined();
      expect((parseToolResult(list) as { processes: unknown[] }).processes).toContainEqual(
        expect.objectContaining({ id: processId }),
      );

      const write = await callTool(
        app,
        mcpSessionId,
        'write_process_response',
        { processId, content: 'hi' },
        nextId++,
        authHeader(otherToken),
      );
      expect(write.error).toBeUndefined();
      expect(write.result?.isError).toBeUndefined();
      expect(parseToolResult(write)).toMatchObject({ written: true, processId });

      const kill = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++, authHeader(otherToken));
      expect(kill.error).toBeUndefined();
      expect(kill.result?.isError).toBeUndefined();
      expect(parseToolResult(kill)).toMatchObject({ killed: true });
    });
  });

  describe('create_conditional_wakeup', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-wakeup');
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { sessionId, workerId, intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const { wakeupId } = parseToolResult(response) as { wakeupId?: unknown };
      expect(typeof wakeupId).toBe('string');

      const deleteResponse = await callTool(app, mcpSessionId, 'delete_conditional_wakeup', { wakeupId }, nextId++);
      expect(deleteResponse.error).toBeUndefined();
      expect(deleteResponse.result?.isError).toBeUndefined();
      expect(parseToolResult(deleteResponse)).toMatchObject({ deleted: true });
    });

    it('(b) embedded, NOT designated Orchestrator: succeeds -- ordinary authorization only (no block)', async () => {
      const caller = await createWorktreeCaller('non-orch-wakeup');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const { wakeupId } = parseToolResult(response) as { wakeupId?: unknown };
      expect(typeof wakeupId).toBe('string');

      const deleteResponse = await callTool(app, mcpSessionId, 'delete_conditional_wakeup', { wakeupId }, nextId++, authHeader(token));
      expect(deleteResponse.error).toBeUndefined();
      expect(deleteResponse.result?.isError).toBeUndefined();
      expect(parseToolResult(deleteResponse)).toMatchObject({ deleted: true });
    });

    // Issue #2376: `create_conditional_wakeup` now runs the SAME
    // Bash-permission check at creation time that the periodic recheck
    // itself runs, so a refused `conditionScript` is rejected immediately
    // rather than silently never notifying. Mirrors `run_process`'s
    // (f)/(h2)/(i) cases above, but asserts creation is REFUSED (no
    // wakeup created) rather than the command itself being blocked.
    it('(c) a planted deny rule matching conditionScript: creation is refused, no wakeup created', async () => {
      await mountMcpApp(async () => ({
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: ['echo WAKEUP_DENY_MARKER*'], allow: [], ask: [] },
      }));
      const caller = await createWorktreeCaller('deny-wakeup');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { intervalSeconds: 30, conditionScript: 'echo WAKEUP_DENY_MARKER:x', onTrueMessage: 'noop' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({
        success: false,
        error: expect.stringContaining('Bash permission rule'),
      });
      // The refusal happens BEFORE `createWakeup` is ever called (CodeRabbit,
      // Issue #2376 follow-up) -- no wakeup was left scheduled for this
      // caller's session despite the refused creation.
      expect(conditionalWakeupManager.listWakeups(caller.sessionId)).toEqual([]);
    });

    // Resolver throw at creation time -- the same fail-closed refusal
    // shape as a matched deny rule, never the raw resolver error text.
    it('(d) the sandbox-config resolver throws: creation is refused with a generic policy-unresolved message', async () => {
      await mountMcpApp(async () => {
        throw new Error('simulated unreadable settings for create_conditional_wakeup');
      });
      const caller = await createWorktreeCaller('unresolved-wakeup');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { success: boolean; error: string };
      expect(data.success).toBe(false);
      expect(data.error).toContain('Bash permission policy could not be resolved');
      expect(data.error).not.toContain('simulated unreadable settings for create_conditional_wakeup');
      // Same as (c): nothing was left scheduled for this refused creation.
      expect(conditionalWakeupManager.listWakeups(caller.sessionId)).toEqual([]);
    });

    // Positive control, same run shape as (c)/(d): absent/empty settings
    // resolve successfully and creation succeeds normally -- confirms the
    // refusals above are attributable to the planted rule / thrown
    // resolver, not to some other change making every creation fail.
    it('(e) positive control: absent settings resolve successfully, creation still succeeds (status: running)', async () => {
      await mountMcpApp(async () => ({
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      }));
      const caller = await createWorktreeCaller('allowed-wakeup');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const result = parseToolResult(response) as { wakeupId?: unknown; status?: unknown };
      expect(typeof result.wakeupId).toBe('string');
      expect(result.status).toBe('running');

      const deleteResponse = await callTool(app, mcpSessionId, 'delete_conditional_wakeup', { wakeupId: result.wakeupId }, nextId++, authHeader(token));
      expect(deleteResponse.error).toBeUndefined();
      expect(parseToolResult(deleteResponse)).toMatchObject({ deleted: true });
    });

    // Issue #2376 (step 4): `create_conditional_wakeup` now ALSO runs a
    // dry-run `resolveAsrtWrapMaterials` check at creation time, alongside
    // the Bash-permission gate above. A resolved+enabled sandboxConfig
    // whose ASRT preparation cannot succeed (here: an elevated identity
    // resolution for an OS user that does not exist, via the real,
    // unmocked `lookupOsUser` -- `lib/git.ts` IS mocked for this whole
    // file via `mock-git-helper.ts`, so a nonexistent-cwd git failure
    // (the sibling mechanism `conditional-wakeup-manager.test.ts` uses)
    // cannot reach this handler; `lookupOsUser` has no such mock) must
    // refuse creation the same way a matched deny rule or a resolver
    // throw does, never leaving a silently-polling wakeup behind.
    it('(d2) the ASRT sandbox-wrap preparation fails: creation is refused with the fixed-message SandboxPreparationError, no raw error text leaked', async () => {
      await mountMcpApp(async () => ({
        enabled: true,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      }));
      const nonexistentOsUsername = 'agent-console-smoke-nonexistent-user-xyz';
      const owner = await userRepository.upsertByOsUid(nextOsUid(), nonexistentOsUsername, `/home/${nonexistentOsUsername}`);
      const session = await sessionManager.createSession(
        {
          type: 'worktree',
          locationPath: os.tmpdir(),
          repositoryId: TEST_REPO_ID,
          worktreeId: `wt-sandbox-prep-${Date.now()}`,
          embeddedAgentId: CLAUDE_SDK_AGENT_ID,
        },
        { createdBy: owner.id },
      );
      const workerId = session.workers.find((w) => w.type === 'embedded-agent')!.id;
      const token = mintToken({ sessionId: session.id, workerId, userId: owner.id });

      // `shouldElevateForUser` reads `AUTH_MODE` directly from the
      // environment (not from the harness's injected `SingleUserMode`), so
      // toggling it here is sufficient to reach `resolveSandboxIdentity`'s
      // elevated branch for this one call -- restored unconditionally.
      const originalAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      let response: Awaited<ReturnType<typeof callTool>>;
      try {
        response = await callTool(
          app,
          mcpSessionId,
          'create_conditional_wakeup',
          { intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
          nextId++,
          authHeader(token),
        );
      } finally {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      }

      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { success: boolean; error: string };
      expect(data.success).toBe(false);
      expect(data.error).toContain("This agent's OS-level sandbox could not be prepared");
      // The raw underlying error text and the OS username must never leak.
      expect(data.error).not.toContain('Could not resolve home directory');
      expect(data.error).not.toContain(nonexistentOsUsername);
      // Same as (c)/(d): nothing was left scheduled for this refused creation.
      expect(conditionalWakeupManager.listWakeups(session.id)).toEqual([]);
    });
  });

  describe('update_repository', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const response = await callTool(
        app,
        mcpSessionId,
        'update_repository',
        { repositoryId: TEST_REPO_ID, description: 'tokenless-update' },
        nextId++,
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ repository: { id: TEST_REPO_ID, description: 'tokenless-update' } });
    });

    it('(b) embedded, NOT designated Orchestrator: succeeds -- ordinary authorization only (no block)', async () => {
      const caller = await createWorktreeCaller('non-orch-update-repo');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'update_repository',
        { repositoryId: TEST_REPO_ID, description: 'now allowed' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ repository: { id: TEST_REPO_ID, description: 'now allowed' } });
    });
  });

  describe('tools/list', () => {
    it('(a) tokenless: all six formerly-blocked names are present', async () => {
      const names = await listToolNames();
      for (const toolName of FORMERLY_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
    });

    it('(b) embedded, NOT designated Orchestrator: all six formerly-blocked names are NOW present (no filter)', async () => {
      const caller = await createWorktreeCaller('non-orch-list-tools');
      const token = mintToken(caller);
      const names = await listToolNames(authHeader(token));
      for (const toolName of FORMERLY_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
      expect(names).toContain('list_sessions');
    });
  });

  describe('verified TERMINAL-agent worker (regression: unaffected, as before)', () => {
    it('keeps full access to all six tools and sees them all in tools/list, despite presenting a real minted bearer token', async () => {
      const caller = await createTerminalWorktreeCaller('terminal-with-token');
      const token = mintToken(caller);

      const run = await callTool(app, mcpSessionId, 'run_process', { command: 'cat' }, nextId++, authHeader(token));
      expect(run.error).toBeUndefined();
      expect(run.result?.isError).toBeUndefined();
      const runData = parseToolResult(run) as { processId?: unknown };
      expect(typeof runData.processId).toBe('string');
      const processId = runData.processId as string;

      const write = await callTool(app, mcpSessionId, 'write_process_response', { processId, content: 'hi' }, nextId++, authHeader(token));
      expect(write.error).toBeUndefined();
      expect(write.result?.isError).toBeUndefined();
      expect(parseToolResult(write)).toMatchObject({ written: true, processId });

      const kill = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++, authHeader(token));
      expect(kill.error).toBeUndefined();
      expect(kill.result?.isError).toBeUndefined();
      expect(parseToolResult(kill)).toMatchObject({ killed: true });

      const updateRepo = await callTool(
        app,
        mcpSessionId,
        'update_repository',
        { repositoryId: TEST_REPO_ID, description: 'updated by terminal caller' },
        nextId++,
        authHeader(token),
      );
      expect(updateRepo.error).toBeUndefined();
      expect(updateRepo.result?.isError).toBeUndefined();
      expect(parseToolResult(updateRepo)).toMatchObject({
        repository: { id: TEST_REPO_ID, description: 'updated by terminal caller' },
      });

      const names = await listToolNames(authHeader(token));
      for (const toolName of FORMERLY_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
    });
  });
});
