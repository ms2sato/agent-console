/**
 * End-to-end tests for Issue #2324's embedded tool policy: `run_process` /
 * `write_process_response` / `kill_process` / `list_processes` /
 * `create_conditional_wakeup` / `update_repository`, over the
 * REAL `createMcpApp` handler chain (real MCP JSON-RPC transport via
 * `callTool` / raw `tools/list` requests), for three caller shapes:
 *
 * (a) tokenless (a terminal agent, or any caller under the harness's
 *     `mcpAuthMode: 'off'` presenting no bearer token) -- unaffected,
 *     exactly as before this Issue (regression).
 * (b) a verified embedded caller (a minted bearer token) whose OWN session
 *     is NOT its repository's designated Orchestrator -- refused by
 *     `checkEmbeddedToolPolicy`, with its exact error text.
 * (c) a verified embedded caller whose OWN session IS its repository's
 *     designated Orchestrator -- succeeds exactly as before.
 * (d) a verified TERMINAL-agent (PTY) caller -- a real minted bearer
 *     token, exactly as multi-user mode mints one for a PTY worker with a
 *     `createdByUserId` -- unaffected, exactly as (a). A caller being
 *     verified (non-null) is NOT the same as a caller being embedded: the
 *     policy gates on the caller's own worker TYPE, resolved fresh per
 *     call, never on "a bearer token was presented" alone.
 *
 * Modeled on `orchestrator-session-designation.test.ts` (real
 * `SqliteSessionRepository` / `SqliteRepositoryRepository`, needed for the
 * `repository_orchestrator_sessions.session_id` FK) and
 * `mcp-self-identity-tools.test.ts` (token minting + `Authorization` header
 * pattern, `mcpAuthMode: 'off'` so tokenless and tokened calls coexist in
 * the same harness).
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { EmbeddedAgentSandboxResolution } from '@agent-console/shared';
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
import { createMcpApp } from '../mcp-server.js';
import { McpTokenRegistry } from '../mcp-auth.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { createWorktreeWithSession } from '../../services/worktree-creation-service.js';
import { deleteWorktree } from '../../services/worktree-deletion-service.js';
import { initializeMcp, callTool, parseToolResult } from './mcp-protocol-test-helpers.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { EMBEDDED_BLOCKED_TOOL_NAMES } from '../mcp-tool-policy.js';
import { CLAUDE_SDK_AGENT_ID } from '../../services/embedded-agent-manager.js';

const TEST_CONFIG_DIR = '/test/config-2324-embedded-tool-policy';
const TEST_REPO_PATH = '/test/repo-2324';
const TEST_REPO_ID = 'repo-2324';

// Shortened from the production default (5000ms) so "cat"/"echo" commands
// settle their inline-vs-still-running branch quickly in test.
const INLINE_WINDOW_MS = 300;

function refusalText(toolName: string): string {
  return `embedded callers may not call \`${toolName}\` unless designated as this repository's Orchestrator`;
}

describe('embedded tool policy (Issue #2324)', () => {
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

  async function mountMcpApp(): Promise<void> {
    registry = new McpTokenRegistry();
    interactiveProcessManager = new InteractiveProcessManager(
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      INLINE_WINDOW_MS,
    );
    conditionalWakeupManager = new ConditionalWakeupManager(() => {});
    const mcpApp = createMcpApp({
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

    // Real DB-backed session repository: the orchestrator caller's
    // designation needs a real `repository_orchestrator_sessions` FK row
    // (migration v41), same rationale as
    // orchestrator-session-designation.test.ts.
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
    conditionalWakeupManager.disposeAll();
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
   * policy actually gates on -- CodeRabbit's finding on the first version
   * of this PR was that a verified caller was treated as "embedded"
   * whenever a bearer token was presented, regardless of the caller's own
   * worker TYPE; see `createTerminalWorktreeCaller` below for the sibling
   * fixture that proves a verified TERMINAL-agent worker is unaffected.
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
   * type must be unaffected by the embedded tool policy.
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
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-run');
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello', sessionId, workerId }, nextId++);
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
    });

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error', async () => {
      const caller = await createWorktreeCaller('non-orch-run');
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('run_process'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-run');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ command: 'echo hello', exited: true, exitCode: 0 });
    });

    // Issue #2348 (Layer 2 PR B2): the CallerCommandContext.sandboxConfig /
    // bashRules split's embedded-agent-caller half (pre-pr-completeness.md
    // Q11's "handler-level test" item). The terminal-agent-caller half of
    // the same split is pinned in `mcp-server.test.ts` (that file's
    // `JsonSessionRepository` fixture cannot satisfy the designation FK
    // this case needs, which is exactly why it lives here instead).
    it('(e) embedded, designated Orchestrator, with a cached sandbox resolution: sandboxConfig equals it, bashRules stays null', async () => {
      const caller = await createWorktreeCaller('sandbox-run');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);

      // The cached resolution a real activation would have set; spied
      // directly (same public accessor the handler reads) rather than
      // waiting on a real embedded-agent activation. The sentinel deny
      // pattern inside it must NOT reach `context.bashRules` -- that field
      // stays null for an embedded caller regardless of what its own
      // sandboxConfig carries.
      const cachedResolution: EmbeddedAgentSandboxResolution = {
        status: 'resolved',
        config: {
          enabled: false,
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          network: { allowedDomains: [], deniedDomains: [] },
          bashRules: { deny: ['should-not-leak-into-terminal-bashRules'], allow: [], ask: [] },
        },
      };
      const resolutionSpy = spyOn(sessionManager, 'getEmbeddedAgentSandboxResolution').mockImplementation(
        (workerId: string) => (workerId === caller.workerId ? cachedResolution : null),
      );
      const runProcessSpy = spyOn(interactiveProcessManager, 'runProcess');
      try {
        const response = await callTool(app, mcpSessionId, 'run_process', { command: 'echo hello' }, nextId++, authHeader(token));
        expect(response.error).toBeUndefined();
        expect(response.result?.isError).toBeUndefined();

        expect(runProcessSpy).toHaveBeenCalledTimes(1);
        const params = runProcessSpy.mock.calls[0]![0];
        expect(params.context.callerKind).toBe('embedded-agent');
        expect(params.context.sandboxConfig).toEqual(cachedResolution);
        expect(params.context.bashRules).toBeNull();
      } finally {
        runProcessSpy.mockRestore();
        resolutionSpy.mockRestore();
      }
    });
  });

  describe('write_process_response', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-write');
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat', sessionId, workerId }, nextId++);
      const { processId } = parseToolResult(started) as { processId: string };

      const response = await callTool(app, mcpSessionId, 'write_process_response', { processId, content: 'hi' }, nextId++);
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ written: true, processId });
    });

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error (before any process lookup)', async () => {
      const caller = await createWorktreeCaller('non-orch-write');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'write_process_response',
        { processId: 'does-not-exist', content: 'hi' },
        nextId++,
        authHeader(token),
      );
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('write_process_response'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-write');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat' }, nextId++, authHeader(token));
      const { processId } = parseToolResult(started) as { processId: string };

      const response = await callTool(
        app,
        mcpSessionId,
        'write_process_response',
        { processId, content: 'hi' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ written: true, processId });
    });
  });

  describe('kill_process', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const { sessionId, workerId } = await createWorktreeCaller('tokenless-kill');
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat', sessionId, workerId }, nextId++);
      const { processId } = parseToolResult(started) as { processId: string };

      const response = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++);
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ killed: true });
    });

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error (before any process lookup)', async () => {
      const caller = await createWorktreeCaller('non-orch-kill');
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'kill_process', { processId: 'does-not-exist' }, nextId++, authHeader(token));
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('kill_process'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-kill');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const started = await callTool(app, mcpSessionId, 'run_process', { command: 'cat' }, nextId++, authHeader(token));
      const { processId } = parseToolResult(started) as { processId: string };

      const response = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ killed: true });
    });
  });

  describe('list_processes', () => {
    it('(a) tokenless: succeeds exactly as before (regression)', async () => {
      const response = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++);
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ processes: [] });
    });

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error', async () => {
      const caller = await createWorktreeCaller('non-orch-list');
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++, authHeader(token));
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('list_processes'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-list');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const response = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++, authHeader(token));
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ processes: [] });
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

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error', async () => {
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
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('create_conditional_wakeup'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-wakeup');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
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

    it('(b) embedded, not designated Orchestrator: refused with the exact policy error', async () => {
      const caller = await createWorktreeCaller('non-orch-update-repo');
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'update_repository',
        { repositoryId: TEST_REPO_ID, description: 'blocked' },
        nextId++,
        authHeader(token),
      );
      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(refusalText('update_repository'));
    });

    it('(c) embedded, designated Orchestrator: succeeds exactly as before', async () => {
      const caller = await createWorktreeCaller('orch-update-repo');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const response = await callTool(
        app,
        mcpSessionId,
        'update_repository',
        { repositoryId: TEST_REPO_ID, description: 'allowed' },
        nextId++,
        authHeader(token),
      );
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ repository: { id: TEST_REPO_ID, description: 'allowed' } });
    });
  });

  describe('tools/list filtering (A4)', () => {
    it('(a) tokenless: all six blocked names are present (unaffected)', async () => {
      const names = await listToolNames();
      for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
    });

    it('(b) embedded, not designated Orchestrator: all six blocked names are absent', async () => {
      const caller = await createWorktreeCaller('non-orch-list-tools');
      const token = mintToken(caller);
      const names = await listToolNames(authHeader(token));
      for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
        expect(names).not.toContain(toolName);
      }
      // A non-blocked tool is still advertised -- the filter removes exactly
      // the six names, not the whole list.
      expect(names).toContain('list_sessions');
    });

    it('(c) embedded, designated Orchestrator: all six blocked names are present', async () => {
      const caller = await createWorktreeCaller('orch-list-tools');
      await repositoryManager.addOrchestratorSession(TEST_REPO_ID, caller.sessionId);
      const token = mintToken(caller);
      const names = await listToolNames(authHeader(token));
      for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
    });

    it('drives the real set_orchestrator_session tool (not a direct repositoryManager call) to reach the exempt list', async () => {
      const caller = await createWorktreeCaller('orch-via-real-tool');
      const token = mintToken(caller);

      // Before designation: still filtered.
      expect(await listToolNames(authHeader(token))).not.toContain('run_process');

      const designateResponse = await callTool(app, mcpSessionId, 'set_orchestrator_session', {}, nextId++, authHeader(token));
      expect(designateResponse.result?.isError).toBeUndefined();

      // After designation via the real tool: no longer filtered.
      expect(await listToolNames(authHeader(token))).toContain('run_process');
    });
  });

  describe('verified TERMINAL-agent worker (regression: a bearer token alone does not make a caller "embedded")', () => {
    it('keeps full access to all six tools despite presenting a real minted bearer token, and is never designated an Orchestrator', async () => {
      const caller = await createTerminalWorktreeCaller('terminal-with-token');
      const token = mintToken(caller);

      // Each step below asserts THREE things, not just `isError` being
      // falsy: `isError` alone is also falsy for a bare JSON-RPC `error`
      // response (no `result` at all, e.g. a transport-level failure
      // before the tool handler ever ran), so a passing "success" here
      // must also show no top-level `error` field AND the actual
      // successful payload shape -- the same pattern the embedded,
      // designated-Orchestrator counterparts above pin via `toMatchObject`.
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

      const list = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++, authHeader(token));
      expect(list.error).toBeUndefined();
      expect(list.result?.isError).toBeUndefined();
      const listData = parseToolResult(list) as { processes?: unknown };
      expect(Array.isArray(listData.processes)).toBe(true);
      expect(listData.processes).toContainEqual(expect.objectContaining({ id: processId }));

      const kill = await callTool(app, mcpSessionId, 'kill_process', { processId }, nextId++, authHeader(token));
      expect(kill.error).toBeUndefined();
      expect(kill.result?.isError).toBeUndefined();
      expect(parseToolResult(kill)).toMatchObject({ killed: true });

      const wakeup = await callTool(
        app,
        mcpSessionId,
        'create_conditional_wakeup',
        { sessionId: caller.sessionId, workerId: caller.workerId, intervalSeconds: 30, conditionScript: 'true', onTrueMessage: 'noop' },
        nextId++,
        authHeader(token),
      );
      expect(wakeup.error).toBeUndefined();
      expect(wakeup.result?.isError).toBeUndefined();
      const wakeupData = parseToolResult(wakeup) as { wakeupId?: unknown };
      expect(typeof wakeupData.wakeupId).toBe('string');
      const deleteWakeup = await callTool(
        app,
        mcpSessionId,
        'delete_conditional_wakeup',
        { wakeupId: wakeupData.wakeupId },
        nextId++,
        authHeader(token),
      );
      expect(deleteWakeup.error).toBeUndefined();
      expect(deleteWakeup.result?.isError).toBeUndefined();
      expect(parseToolResult(deleteWakeup)).toMatchObject({ deleted: true });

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
    });

    it('sees all six blocked names in tools/list, despite presenting a real minted bearer token', async () => {
      const caller = await createTerminalWorktreeCaller('terminal-with-token-list');
      const token = mintToken(caller);
      const names = await listToolNames(authHeader(token));
      for (const toolName of EMBEDDED_BLOCKED_TOOL_NAMES) {
        expect(names).toContain(toolName);
      }
    });
  });
});
