import { describe, it, expect, beforeEach, afterEach, mock, jest, spyOn } from 'bun:test';
import { inspectClaudeSettingsLayer, buildSandboxRefusalText } from '@agent-console/shared';
import { vol } from 'memfs';
import { Hono } from 'hono';
import * as path from 'path';
import * as os from 'os';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { buildMessageCallbackPrompt } from '../../services/message-callback-prompt.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import {
  SessionManager,
} from '../../services/session-manager.js';
import {
  RepositoryManager,
} from '../../services/repository-manager.js';
import { AgentManager } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { SqliteRepositoryRepository } from '../../repositories/sqlite-repository-repository.js';
import { SqliteSharedAccountRepository } from '../../repositories/sqlite-shared-account-repository.js';
import { SqliteWorktreeRepository } from '../../repositories/sqlite-worktree-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SqliteArtifactRepository } from '../../repositories/sqlite-artifact-repository.js';
import { SqliteBookmarkRepository } from '../../repositories/sqlite-bookmark-repository.js';
import { WorktreeService } from '../../services/worktree-service.js';
import { extractPromptFromSpawnCommand } from '../../__tests__/utils/extract-prompt-from-command.js';
import { TimerManager } from '../../services/timer-manager.js';
import { ConditionalWakeupManager } from '../../services/conditional-wakeup-manager.js';
import { InteractiveProcessManager } from '../../services/interactive-process-manager.js';
import { AnnotationService } from '../../services/annotation-service.js';
import { InterSessionMessageService } from '../../services/inter-session-message-service.js';
import { PROCESS_WAKES_ITSELF, TIMER_REFUSED_PROCESS_RUNNING } from '../../services/process-output-router.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { createMcpApp, type McpDependencies } from '../mcp-server.js';
import { McpTokenRegistry, type McpAuthMode } from '../mcp-auth.js';
import { serverConfig } from '../../lib/server-config.js';
import { rootLogger } from '../../lib/logger.js';
import { resolveEmbeddedAgentSandboxConfig } from '../../services/embedded-agent-sandbox-config.js';
import { createWorktreeWithSession } from '../../services/worktree-creation-service.js';
import { deleteWorktree, _getDeletionsInProgress } from '../../services/worktree-deletion-service.js';
import type { SuggestSessionMetadataFn } from '../../services/session-metadata-suggester.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { createSessionMessagePort } from '../../services/bootstrap/session-ports.js';
import type {
  AgentDirectoryEntry,
  EmbeddedAgentDefinition,
  AppServerMessage,
  InteractiveProcessInfo,
} from '@agent-console/shared';
import type { PersistedWorker } from '../../repositories/persisted-types.js';
import type {
  DeferredWorkerNotificationRecord,
  DeferredWorkerNotificationRepository,
  NewDeferredWorkerNotification,
} from '../../repositories/deferred-worker-notification-repository.js';
import { spawnAsUser, type runAsUser, type SpawnAsUserFn, type SpawnAsUserOpts } from '../../services/privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { TEST_NOTIFICATION_ENTER } from '../../__tests__/utils/notification-enter-test-timing.js';

// Mock session-metadata-suggester to avoid spawning real agent processes.
// Declaring the parameter type makes `mock.calls` typed correctly so the
// Issue #876 tests can read `mock.calls[0][0].requestUser` without casting.
const mockSuggestSessionMetadata = mock(
  async (_request: Parameters<SuggestSessionMetadataFn>[0]) => ({
    branch: 'feat/auto-generated-branch',
    title: 'Auto-Generated Title',
  }),
);

// github-pr-service mocks (injected via McpDependencies). Typed signatures
// so `mock.calls[0][2]` is reachable in the Issue #885 elevation tests.
const mockFindOpenPullRequest = mock<
  (branch: string, cwd: string, requestUsername: string | null) =>
    Promise<{ number: number; title: string } | null>
>(async () => null);
const mockFetchPullRequestUrl = mock<
  (branch: string, cwd: string, requestUsername: string | null) => Promise<string | null>
>(async () => null);

/**
 * Captures the content written to each prompt file via the injected
 * `runAsUserImpl` seam below (Issue #1234), keyed by destination file path.
 * `writeUserOwnedSecretFile`'s command ends in `cat > '<path>'`; the actual
 * payload travels via `opts.stdin`, never through argv/the command string
 * (see privilege-elevation.ts). Reset in `beforeEach`. Consumed by
 * `getAgentPromptForSession` below to recover the delivered prompt text now
 * that it no longer travels inline in the spawn command.
 */
const capturedPromptFileWrites = new Map<string, string>();

/**
 * Always-success fake for WorkerManager's `runAsUser`-shaped elevation
 * calls, injected via SessionManager's `runAsUserImpl` seam (Issue #1234).
 * `delegate_to_worktree` always activates its agent worker with a non-empty
 * `initialPrompt`, and that write is NOT AUTH_MODE-gated -- without this
 * fake, `activateAgentWorkerPty`'s prompt-file write would hit the REAL
 * elevation helper's `Bun.spawn(['sh', '-c', ...])` subprocess against the
 * real filesystem (memfs mocking here only covers `fs`/`fs/promises`, not
 * real subprocess spawns), and fail with a real `mkdir: Permission denied`
 * under the synthetic `TEST_CONFIG_DIR` used by this suite.
 *
 * Discriminates the prompt-file write call by its `cat >` command shape
 * (mirrors `createCommandDiscriminatingRunAsUser` in worker-manager.test.ts)
 * and captures its content rather than loosening the tests that inspect the
 * delivered prompt text.
 */
const fakeRunAsUserAlwaysSuccess: typeof runAsUser = async (opts) => {
  const writeMatch = opts.command.match(/cat > '((?:[^']|'\\'')*)'$/);
  if (writeMatch && typeof opts.stdin === 'string') {
    const filePath = writeMatch[1].replace(/'\\''/g, "'");
    capturedPromptFileWrites.set(filePath, opts.stdin);
  }
  return {
    stdout: '',
    stderr: '',
    exitCode: 0,
    timedOut: false, cwdFailed: false,
  };
};

/**
 * Fake spawnAsUser for the embedded-agent loop subprocess (Issue #1260
 * PR-1). Needed because `delegate_to_worktree` now eagerly activates an
 * embedded-agent initial worker as part of the tool call itself -- without
 * this seam, the two `should create an embedded-agent initial worker...`
 * tests below would hit the REAL `spawnAsUser` and attempt a real `bun`
 * subprocess spawn. Mirrors `websocket/__tests__/routes-embedded-agent.test.ts`'s
 * `makeFakeSpawn` (never emits stdout on its own -- these tests only assert
 * that activation was attempted, not on the loop's own event stream).
 * Reset in `beforeEach`; deactivated in `afterEach` via `simulateExit` so no
 * activated worker's `subprocess.exited` await / stdout reader outlives the
 * test.
 */
function makeFakeEmbeddedAgentDelegateSpawn(): {
  fn: SpawnAsUserFn;
  captured: SpawnAsUserOpts[];
  stdinWrites: string[];
  pushLine: (obj: unknown) => void;
  simulateExit: (code: number) => void;
  throwOnNextSpawn: Error | null;
} {
  const captured: SpawnAsUserOpts[] = [];
  const stdinWrites: string[] = [];

  let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });

  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
  let exitSimulated = false;
  const simulateExit = (code: number) => {
    if (exitSimulated) return;
    exitSimulated = true;
    resolveExited(code);
    stdoutCtrl.close();
    stderrCtrl.close();
  };

  const encoder = new TextEncoder();
  const pushLine = (obj: unknown) => {
    stdoutCtrl.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
  };

  const stdin: FakeFileSink = {
    write: (chunk: string | Uint8Array) => {
      stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      return 0;
    },
    end: () => 0,
    flush: () => 0,
  };

  const subprocess: FakeSubprocess = {
    pid: 8765,
    exited,
    stdin,
    stdout,
    stderr,
    kill: () => {},
  };

  // Mirrors `delegate-embedded-agent-activation.test.ts`'s `makeFakeEmbeddedSpawn`
  // `throwOnNextSpawn` hook (Issue #1260 PR-2), used to simulate a non-marker
  // spawn failure for send_session_message's generic-fallback classification test.
  const state = { throwOnNextSpawn: null as Error | null };

  const fn: SpawnAsUserFn = (opts) => {
    if (state.throwOnNextSpawn) {
      const err = state.throwOnNextSpawn;
      state.throwOnNextSpawn = null;
      throw err;
    }
    captured.push(opts);
    return toSpawnAsUserResult({ subprocess, stdin, elevated: false });
  };

  return {
    fn,
    captured,
    stdinWrites,
    pushLine,
    simulateExit,
    get throwOnNextSpawn() {
      return state.throwOnNextSpawn;
    },
    set throwOnNextSpawn(err: Error | null) {
      state.throwOnNextSpawn = err;
    },
  };
}

const QUEUED_NOTE = 'Stored. AgentConsole delivers it when the worker can take it; do not send it again.';
const PAUSED_NOTE =
  'Stored. The session is paused; it is delivered after someone resumes the session. Do not send it again.';

// Test config directory
const TEST_CONFIG_DIR = '/test/config';
const TEST_REPO_PATH = '/test/repo';

// Embedded-agent definition the createWorker path resolves against, mirroring
// worker-lifecycle-manager.test.ts's EMBEDDED_AGENT_DEF. Used by the
// get_session_status activityState tests (Issue #1128).
/**
 * In-memory store for notifications deferred while a target session is paused.
 * This file's sessions live in a JSON file, not in the database, so the real
 * repository's foreign keys cannot be satisfied here; its own tests cover them.
 */
class InMemoryDeferredRepository implements DeferredWorkerNotificationRepository {
  rows: DeferredWorkerNotificationRecord[] = [];
  async insert(row: NewDeferredWorkerNotification): Promise<void> { this.rows.push(row); }
  async listBySession(sessionId: string) { return this.rows.filter((r) => r.sessionId === sessionId); }
  async deleteByIds(ids: string[]) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !ids.includes(r.id));
    return before - this.rows.length;
  }
  async countBySession(sessionId: string) { return this.rows.filter((r) => r.sessionId === sessionId).length; }
}

const TEST_EMBEDDED_AGENT_DEF: EmbeddedAgentDefinition = {
  id: 'def-1',
  name: 'My Local Model',
  engine: 'openai-api',
  provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
  isBuiltIn: false,
  createdBy: 'user-1',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

// Owner id -> username table behind the stub `usernameLookup` handed to the
// SessionManager; any id absent here resolves to `null`, like a cache miss.
const TEST_USERNAMES_BY_ID: Record<string, string> = { 'owner-alice-id': 'alice' };

// Map-backed embedded-agent registry stub, reset in `beforeEach` (mirrors
// `mcpRunAsUserCapture` / `mockSuggestSessionMetadata` reset pattern) so
// tests don't leak dynamically-registered fixtures into each other.
// Seeded with `TEST_EMBEDDED_AGENT_DEF` by default so the pre-existing
// `get_session_status` activityState tests keep resolving 'def-1'.
// `getAllEmbeddedAgents` is required by `delegate_to_worktree`'s
// agentName resolver (Issue #1161).
let embeddedAgentDefsById: Map<string, EmbeddedAgentDefinition>;

// Also satisfies AgentSurface<'embedded'> (Issue #1160 PR-A) so it can be
// passed as the `embedded` surface to a real AgentDirectory in tests. The
// pre-existing getEmbeddedAgent/getAllEmbeddedAgents methods are kept
// unmodified -- SessionManager.create(...) still consumes this same stub
// object via its `Pick<EmbeddedAgentManager, 'getEmbeddedAgent'>` param.
const testEmbeddedAgentManagerStub = {
  kind: 'embedded' as const,
  getEmbeddedAgent: (id: string): EmbeddedAgentDefinition | undefined =>
    embeddedAgentDefsById.get(id),
  getAllEmbeddedAgents: (): EmbeddedAgentDefinition[] =>
    Array.from(embeddedAgentDefsById.values()),
  list: (): Extract<AgentDirectoryEntry, { kind: 'embedded' }>[] =>
    Array.from(embeddedAgentDefsById.values()).map((agent) => ({ kind: 'embedded' as const, agent })),
  get: (id: string): Extract<AgentDirectoryEntry, { kind: 'embedded' }> | undefined => {
    const agent = embeddedAgentDefsById.get(id);
    return agent ? { kind: 'embedded', agent } : undefined;
  },
  findByName: (name: string): Extract<AgentDirectoryEntry, { kind: 'embedded' }>[] =>
    Array.from(embeddedAgentDefsById.values())
      .filter((a) => a.name === name)
      .map((agent) => ({ kind: 'embedded' as const, agent })),
};

// Create mock PTY factory
const ptyFactory = createMockPtyFactory(30000);

// ---------- MCP protocol helpers ----------

/**
 * Initialize MCP session by sending the initialize request and notifications/initialized.
 * Returns the Mcp-Session-Id header value (may be empty if sessions are not managed).
 */
async function initializeMcp(app: Hono, extraHeaders?: Record<string, string>): Promise<string> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
      id: 1,
    }),
  });

  expect(res.status).toBe(200);

  const sessionId = res.headers.get('mcp-session-id') ?? '';

  // Send initialized notification
  await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  });

  return sessionId;
}

/**
 * Call an MCP tool and return the parsed JSON-RPC response.
 */
async function callTool(
  app: Hono,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id: number = 2,
  extraHeaders?: Record<string, string>,
): Promise<{ result?: { content: Array<{ type: string; text: string }>; isError?: boolean }; error?: unknown }> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: args },
      id,
    }),
  });

  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
    error?: unknown;
  };
}

/**
 * Extract the parsed text content from a tool call result.
 */
function parseToolResult(response: Awaited<ReturnType<typeof callTool>>): unknown {
  const text = response.result?.content?.[0]?.text;
  if (!text) return undefined;
  return JSON.parse(text);
}

/**
 * Poll `cond` until it's true or `timeoutMs` elapses. Needed for assertions
 * that depend on `fakeEmbeddedSpawn.pushLine`'s effect being processed by the
 * service's background stdout-reader loop, which is not directly awaited by
 * `callTool` (mirrors `embedded-agent-worker-service.test.ts`'s `waitFor`).
 */
async function waitFor(cond: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * Call an MCP tool expecting a TRANSPORT-level rejection (Issue #1269): a
 * caller with no verified identity under `AGENT_CONSOLE_MCP_AUTH=enforce`
 * never reaches the tool body at all -- `createMcpAuthMiddleware` rejects
 * the request with an HTTP 401 and a plain `{ error: string }` body before
 * `transport.handleRequest` (and therefore any `checkCallerOwnsSession`
 * call site) ever runs. This is a different response shape from `callTool`,
 * which asserts HTTP 200 and expects a JSON-RPC tool-result envelope --
 * appropriate for the "presented but rejected inside the tool" scenarios,
 * not for "rejected before the tool was ever reached".
 */
async function callToolExpectTransportRejection(
  app: Hono,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id: number = 2,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; error: string }> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: args },
      id,
    }),
  });
  const body = (await res.json()) as { error: string };
  return { status: res.status, error: body.error };
}

// ---------- Tests ----------

// Shortened from the production default so the tests that run a long command
// through run_process do not each wait the full production window.
const RUN_PROCESS_INLINE_WINDOW_MS = 1500;

describe('MCP Server Tools', () => {
  let app: Hono;
  let sessionManager: SessionManager;
  let sessionRepositoryForManager: JsonSessionRepository;
  let agentManager: AgentManager;
  let repositoryManager: RepositoryManager;
  let timerManager: TimerManager;
  let conditionalWakeupManager: ConditionalWakeupManager;
  let interactiveProcessManager: InteractiveProcessManager;
  let worktreeService: WorktreeService;
  let annotationService: AnnotationService;
  let userRepository: SqliteUserRepository;
  let artifactRepository: SqliteArtifactRepository;
  let bookmarkRepository: SqliteBookmarkRepository;
  let testJobQueue: JobQueue;
  let mcpSessionId: string;
  // Track unique IDs for tool calls to avoid collisions in the shared transport
  let nextId: number;
  // Issue #1260 PR-1: embedded-agent loop subprocess fake, see
  // `makeFakeEmbeddedAgentDelegateSpawn` above.
  let fakeEmbeddedSpawn: ReturnType<typeof makeFakeEmbeddedAgentDelegateSpawn>;
  let deferredRepository: InMemoryDeferredRepository;

  /**
   * Capture of the `runAsUser` invocation made by the injected stub on the
   * `WorktreeService`. The `setupDelegateEnvironment` helper reads
   * `capturedWorktreePath` to drive `listWorktrees` so the orchestration
   * tests see the just-created worktree. Tests that need to simulate
   * `git worktree add` failing can override `responseOverride`. Reset in
   * each `beforeEach`.
   */
  const mcpRunAsUserCapture: {
    lastCommand: string;
    capturedWorktreePath: string;
    responseOverride: { stdout: string; stderr: string; exitCode: number; timedOut: boolean, cwdFailed: false } | null;
  } = {
    lastCommand: '',
    capturedWorktreePath: '',
    responseOverride: null,
  };

  /**
   * Re-create the MCP app and initialize a new MCP session.
   * Call this after replacing the repositoryManager to ensure
   * the MCP tools see the updated dependencies.
   */
  async function remountMcpApp(
    authOpts?: {
      mcpAuthMode?: McpAuthMode;
      mcpTokenRegistry?: McpTokenRegistry;
      broadcastToApp?: (msg: AppServerMessage) => void;
      /**
       * Test-only override of the injected `deleteWorktree` dependency
       * (e.g. a spy wrapping the real implementation, Issue #2335). Defaults
       * to the real production function.
       */
      deleteWorktree?: typeof deleteWorktree;
      /**
       * Test seam (Issue #2348): injected `resolveEmbeddedAgentSandboxConfig`
       * override, letting a test plant a Bash permission rule set for
       * `run_process`'s terminal-agent gate without a real settings.json
       * file or real elevation. Defaults to the real implementation.
       */
      resolveEmbeddedAgentSandboxConfigFn?: McpDependencies['resolveEmbeddedAgentSandboxConfigFn'];
      isManagedSession?: McpDependencies['isManagedSession'];
    },
  ): Promise<void> {
    const agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: testEmbeddedAgentManagerStub });
    const mcpApp = createMcpApp({ sessionManager, repositoryManager, agentManager, agentDirectory, timerManager, conditionalWakeupManager, interactiveProcessManager, worktreeService, annotationService, interSessionMessageService: new InterSessionMessageService(), suggestSessionMetadata: mockSuggestSessionMetadata, createWorktreeWithSession, deleteWorktree: authOpts?.deleteWorktree ?? deleteWorktree, userRepository, artifactRepository, bookmarkRepository, broadcastToApp: authOpts?.broadcastToApp ?? (() => {}), findOpenPullRequest: mockFindOpenPullRequest, fetchPullRequestUrl: mockFetchPullRequestUrl, mcpAuthMode: authOpts?.mcpAuthMode, mcpTokenRegistry: authOpts?.mcpTokenRegistry, resolveEmbeddedAgentSandboxConfigFn: authOpts?.resolveEmbeddedAgentSandboxConfigFn, isManagedSession: authOpts?.isManagedSession ?? (() => false) });
    app = new Hono();
    app.route('', mcpApp);

    // Issue #1269: under `enforce`, the transport-level gate now rejects the
    // handshake itself when tokenless (it runs for EVERY /mcp request, not
    // just tool calls). Mint a throwaway "test harness" token purely to get
    // this helper's `initialize` / `notifications/initialized` calls past
    // that gate. This is unrelated to -- and does not interfere with -- the
    // per-test tool-call token scenarios below: `mcpCallerStorage` resolves
    // the caller fresh from the Authorization header on EACH HTTP request,
    // not once per MCP session, so a tool call that presents no token (or a
    // different token) still exercises exactly the auth path it intends to.
    let initializeHeaders: Record<string, string> | undefined;
    if (authOpts?.mcpAuthMode === 'enforce' && authOpts.mcpTokenRegistry) {
      const handshakeToken = authOpts.mcpTokenRegistry.mint({
        sessionId: 'test-harness-handshake-session',
        workerId: 'test-harness-handshake-worker',
        userId: 'test-harness-handshake-user',
      });
      initializeHeaders = { Authorization: `Bearer ${handshakeToken}` };
    }

    mcpSessionId = await initializeMcp(app, initializeHeaders);
  }

  const MANAGED_REFUSAL =
    "This session is declared in the server's bootstrap config and is kept running by the server. " +
    'An agent cannot close, remove, pause or resume it. Ask a person to pause it (to stop it) or resume it in the UI; the server itself resumes one that it paused. To remove it for good, remove it from the config file, restart the server, then delete it in the UI.';

  /** The SessionManager under test; `beforeEach` builds it, and a test may rebuild it with overrides. */
  function createSessionManager(
    overrides: Partial<Parameters<typeof SessionManager.create>[0]> = {},
  ): Promise<SessionManager> {
    return SessionManager.create({
      notificationEnter: TEST_NOTIFICATION_ENTER,
      deferredNotificationRepository: deferredRepository,
      // Resolve the agent-worker output-quiet gate immediately so the resume
      // digest does not wait on real output/settle timers.
      readiness: { minOutputBytes: 0, settleMs: 0, capMs: 50 },
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository: sessionRepositoryForManager,
      jobQueue: testJobQueue,
      agentManager,
      annotationService,
      mcpTokenRegistry: new McpTokenRegistry(),
      runAsUserImpl: fakeRunAsUserAlwaysSuccess,
      spawnAsUserFn: fakeEmbeddedSpawn.fn,
      repositoryLookup: repositoryLookupFromSlug(async (id: string) => repositoryManager?.getRepositorySlug(id)),
      repositoryEnvLookup: {
        getRepositoryInfo: (id: string) => {
          const r = repositoryManager?.getRepository(id);
          return r ? { name: r.name, path: r.path, envVars: r.envVars } : undefined;
        },
        getWorktreeIndexNumber: async () => 0,
      },
      embeddedAgentManager: testEmbeddedAgentManagerStub,
      usernameLookup: { getUsername: (userId: string) => TEST_USERNAMES_BY_ID[userId] ?? null },
      ...overrides,
    });
  }

  beforeEach(async () => {
    await closeDatabase();

    // Setup memfs with config directory structure
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    // Initialize in-memory database
    await initializeDatabase(':memory:');

    // Create job queue with the in-memory database
    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    // Reset process mock and mark current process as alive
    resetProcessMock();
    mockProcess.markAlive(process.pid);

    // Reset PTY factory
    ptyFactory.reset();

    // Reset git mocks to defaults
    resetGitMocks();

    // Reset the runAsUser capture (used by setupDelegateEnvironment to
    // resolve the worktree path captured from the spawned git command).
    mcpRunAsUserCapture.lastCommand = '';
    mcpRunAsUserCapture.capturedWorktreePath = '';
    mcpRunAsUserCapture.responseOverride = null;

    // Reset the prompt-file write capture (Issue #1234, used by
    // getAgentPromptForSession below).
    capturedPromptFileWrites.clear();

    // Reset the embedded-agent registry stub, seeded with the default
    // fixture (see `testEmbeddedAgentManagerStub` comment above).
    embeddedAgentDefsById = new Map([[TEST_EMBEDDED_AGENT_DEF.id, TEST_EMBEDDED_AGENT_DEF]]);

    // Reset session metadata suggester mock
    mockSuggestSessionMetadata.mockReset();
    mockSuggestSessionMetadata.mockImplementation(async () => ({
      branch: 'feat/auto-generated-branch',
      title: 'Auto-Generated Title',
    }));

    // Reset worktree-deletion-service state
    _getDeletionsInProgress().clear();

    // Reset github-pr-service mocks
    mockFindOpenPullRequest.mockReset();
    mockFindOpenPullRequest.mockImplementation(async () => null);
    mockFetchPullRequestUrl.mockReset();
    mockFetchPullRequestUrl.mockImplementation(async () => null);

    // Create session repository
    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    // Create AgentManager for dependency injection
    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));

    // Create UserRepository for delegate_to_worktree's username resolution.
    // Tests that exercise the resolved-username path seed entries via
    // `userRepository.upsertByOsUid(...)`; tests that exercise the null
    // fallback rely on findById returning null for unknown UUIDs.
    userRepository = new SqliteUserRepository(db);
    artifactRepository = new SqliteArtifactRepository(db);
    bookmarkRepository = new SqliteBookmarkRepository(db);

    // Create AnnotationService
    annotationService = new AnnotationService();

    // Issue #1260 PR-1: fresh fake for each test (see declaration comment
    // above); `delegate_to_worktree` now eagerly activates an embedded-agent
    // initial worker, so this seam is required even though most tests never
    // exercise it.
    fakeEmbeddedSpawn = makeFakeEmbeddedAgentDelegateSpawn();

    deferredRepository = new InMemoryDeferredRepository();

    // Create SessionManager directly
    sessionRepositoryForManager = sessionRepository;
    sessionManager = await createSessionManager();

    // Create RepositoryManager (initially empty). Tests that create worktree
    // sessions via sessionManager must call `registerRepoForTests('repo-1')`
    // before doing so.
    repositoryManager = await RepositoryManager.create({ jobQueue: testJobQueue });

    // Create TimerManager (no-op callback for tests)
    timerManager = new TimerManager(() => {});

    // Create ConditionalWakeupManager (no-op callback for tests)
    conditionalWakeupManager = new ConditionalWakeupManager(async () => 'delivered');

    // Create InteractiveProcessManager (no-op callbacks for tests)
    interactiveProcessManager = new InteractiveProcessManager(
      () => {},
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      RUN_PROCESS_INLINE_WINDOW_MS,
    );

    // Create WorktreeService with in-memory database. Inject a stub
    // `runAsUser` that pretends `git worktree add` succeeded. The
    // `delegate_to_worktree` tests below also need to capture the worktree
    // path from the spawn command (the path is generated with a random
    // suffix), so the stub parses the command and shares the captured value
    // via `mcpRunAsUserCapture` for the per-test `setupDelegateEnvironment`
    // helper. The detailed `git worktree add` shape is verified by
    // worktree-service.test.ts and privilege-elevation.test.ts.
    worktreeService = new WorktreeService({
      db,
      runAsUserImpl: async (opts) => {
        mcpRunAsUserCapture.lastCommand = opts.command;
        // The command shape is: `'git' 'worktree' 'add' ['-b' '<branch>'] '<path>' [<branch>|<base>]`
        // with single-quote escaped args. The worktree path is the first
        // (and only) token containing `/worktrees/wt-`. The test data does
        // not include single quotes inside arg values, so a simple
        // `'[^']*'` pattern is sufficient -- shell single-quote escaping
        // (real form: `'\''` = end-quote, literal-quote, start-quote) is
        // not exercised here.
        const tokens = Array.from(opts.command.matchAll(/'([^']*)'/g)).map(
          (m) => m[1],
        );
        const wtPath = tokens.find((t) => t.includes('/worktrees/wt-'));
        if (wtPath) {
          mcpRunAsUserCapture.capturedWorktreePath = wtPath;
          // Mirror what real `git worktree add` does on disk so the
          // post-create sanity-net `fsPromises.stat` (Issue #854) finds
          // the directory. The stub still bypasses real git, but the
          // creation-service contract assumes the directory exists after
          // a successful exitCode 0.
          const fs = await import('fs');
          fs.mkdirSync(wtPath, { recursive: true });
        }
        if (mcpRunAsUserCapture.responseOverride) {
          return mcpRunAsUserCapture.responseOverride;
        }
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      },
    });

    // Create MCP app with injected dependencies and initialize MCP session
    await remountMcpApp();
    nextId = 10;
  });

  /**
   * Register `repo-1` in the current RepositoryManager so tests that create
   * worktree sessions via `sessionManager.createSession({ repositoryId: 'repo-1' })`
   * can resolve the slug. After Stage 2 of the session-data-path refactor,
   * unknown repositories throw RepositoryNotFoundError at creation time.
   */
  async function registerTestRepo(
    id = 'repo-1',
    name = 'test-repo',
    repoPath = '/test/repo',
  ): Promise<void> {
    const db = getDatabase();
    const sqliteRepoRepo = new SqliteRepositoryRepository(db);
    await sqliteRepoRepo.save({
      id,
      name,
      path: repoPath,
      createdAt: new Date().toISOString(),
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    });
    // Ensure the path exists in memfs so RepositoryManager.initialize()
    // doesn't filter it out on load.
    const fs = await import('fs');
    fs.mkdirSync(repoPath, { recursive: true });
    repositoryManager = await RepositoryManager.create({
      repository: sqliteRepoRepo,
      jobQueue: testJobQueue,
    });
    await remountMcpApp();
  }

  /**
   * Create a real, owned parent session and return the ids `delegate_to_worktree`
   * now requires (Issue #1293 S1/S3/S3b). `createdBy` only needs to be a
   * non-empty string -- it does not need to resolve in `userRepository` --
   * since S3(b) only rejects an UNSET `createdBy`, not an orphan UUID.
   * `parentWorkerId` must be the REAL id of an agent worker on the created
   * session (S3b resolves it against `parentSession.workers` and requires
   * `canReceiveNotifications`) -- a fabricated placeholder string is no
   * longer accepted. Tests that specifically exercise parent-resolution
   * edge cases (missing session, no createdBy, orphan UUID, missing/wrong
   * worker) create their own parent session inline instead of using this
   * helper.
   */
  async function createValidDelegateParent(
    createdBy = 'delegate-test-parent-user',
  ): Promise<{ parentSessionId: string; parentWorkerId: string }> {
    const parent = await sessionManager.createSession(
      { type: 'quick', locationPath: TEST_REPO_PATH },
      { createdBy },
    );
    const agentWorker = parent.workers.find((w) => w.type === 'agent' || w.type === 'embedded-agent');
    if (!agentWorker) {
      throw new Error('createValidDelegateParent: created session has no agent worker');
    }
    return { parentSessionId: parent.id, parentWorkerId: agentWorker.id };
  }

  /**
   * Find a real message-capable worker id on an already-created session
   * (Issue #1293 S3b), for tests that construct their own parent session
   * inline (e.g. to control `createdBy`) rather than using
   * `createValidDelegateParent`.
   */
  function firstAgentWorkerId(session: Awaited<ReturnType<typeof sessionManager.createSession>>): string {
    const worker = session.workers.find((w) => w.type === 'agent' || w.type === 'embedded-agent');
    if (!worker) {
      throw new Error('firstAgentWorkerId: session has no agent worker');
    }
    return worker.id;
  }

  afterEach(async () => {
    // Issue #1260 PR-1: deactivate any embedded-agent worker `delegate_to_worktree`
    // activated during the test (mirrors routes-embedded-agent.test.ts's afterEach)
    // so the fake subprocess's `exited` await / stdout reader don't outlive the test.
    if (sessionManager) {
      for (const session of sessionManager.getAllSessions()) {
        for (const worker of session.workers) {
          if (worker.type === 'embedded-agent' && worker.activated) {
            const deactivatePromise = sessionManager.deactivateEmbeddedAgentWorker(session.id, worker.id);
            fakeEmbeddedSpawn.simulateExit(0);
            await deactivatePromise;
          }
        }
      }
    }
    timerManager.disposeAll();
    await conditionalWakeupManager.disposeAll();
    interactiveProcessManager.disposeAll();
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  // ===========================================================================
  // list_agents
  // ===========================================================================

  describe('list_agents', () => {
    it('should return the built-in claude-code agent by default', async () => {
      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<{
          id: string;
          name: string;
          description?: string;
          isBuiltIn: boolean;
          capabilities: {
            supportsContinue: boolean;
            supportsHeadlessMode: boolean;
            supportsActivityDetection: boolean;
          };
        }>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.agents.length).toBeGreaterThanOrEqual(1);

      const builtIn = data.agents.find((a) => a.id === 'claude-code-builtin');
      expect(builtIn).toBeDefined();
      expect(builtIn!.name).toBe('Claude Code');
      expect(builtIn!.isBuiltIn).toBe(true);
      expect(builtIn!.capabilities).toBeDefined();
    });

    it('should include custom agents after registration', async () => {
      await agentManager.registerAgent({
        name: 'Custom Agent',
        commandTemplate: 'custom-agent {{prompt}}',
        description: 'A custom test agent',
      });

      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<{
          kind: string;
          id: string;
          name: string;
          description?: string;
          isBuiltIn?: boolean;
        }>;
      };

      // `beforeEach` always seeds `embeddedAgentDefsById` with one entry
      // (Issue #1160 PR-A parity), so the total count includes it. Filter
      // to terminal agents to keep this test's focus on terminal
      // registration count.
      const terminalAgents = data.agents.filter((a) => a.kind === 'terminal');
      expect(terminalAgents).toHaveLength(2);

      const custom = terminalAgents.find((a) => a.name === 'Custom Agent');
      expect(custom).toBeDefined();
      expect(custom!.description).toBe('A custom test agent');
      expect(custom!.isBuiltIn).toBe(false);
    });

    it('should include embedded agents with kind "embedded" and no terminal-only fields', async () => {
      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<Record<string, unknown>>;
      };

      const embedded = data.agents.find((a) => a.kind === 'embedded');
      expect(embedded).toBeDefined();
      expect(embedded!.id).toBe(TEST_EMBEDDED_AGENT_DEF.id);
      expect(embedded!.name).toBe(TEST_EMBEDDED_AGENT_DEF.name);
      expect(embedded).not.toHaveProperty('isBuiltIn');
      expect(embedded).not.toHaveProperty('capabilities');
    });

    it('should tag terminal agents with kind "terminal"', async () => {
      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<{ kind: string; id: string }>;
      };

      const builtIn = data.agents.find((a) => a.id === 'claude-code-builtin');
      expect(builtIn).toBeDefined();
      expect(builtIn!.kind).toBe('terminal');
    });

    it('should not expose internal template fields', async () => {
      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<Record<string, unknown>>;
      };

      for (const agent of data.agents) {
        expect(agent).not.toHaveProperty('commandTemplate');
        expect(agent).not.toHaveProperty('continueTemplate');
        expect(agent).not.toHaveProperty('headlessTemplate');
        expect(agent).not.toHaveProperty('activityPatterns');
        expect(agent).not.toHaveProperty('createdAt');
      }
    });

    it('should include all capability flags as booleans (terminal agents only)', async () => {
      const response = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        agents: Array<{
          kind: string;
          capabilities?: {
            supportsContinue: unknown;
            supportsHeadlessMode: unknown;
            supportsActivityDetection: unknown;
          };
        }>;
      };

      const terminalAgents = data.agents.filter((a) => a.kind === 'terminal');
      expect(terminalAgents.length).toBeGreaterThanOrEqual(1);
      for (const agent of terminalAgents) {
        expect(agent.capabilities).toBeDefined();
        expect(typeof agent.capabilities!.supportsContinue).toBe('boolean');
        expect(typeof agent.capabilities!.supportsHeadlessMode).toBe('boolean');
        expect(typeof agent.capabilities!.supportsActivityDetection).toBe('boolean');
      }
    });
  });

  // ===========================================================================
  // list_repositories
  // ===========================================================================

  describe('list_repositories', () => {
    async function setupRepoManager(repos: Array<{
      id: string;
      name: string;
      path: string;
      description?: string | null;
    }> = []): Promise<void> {
      const db = getDatabase();
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      for (const repo of repos) {
        await sqliteRepoRepo.save({
          ...repo,
          createdAt: new Date().toISOString(),
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        });
      }
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });
      await remountMcpApp();
    }

    it('should return empty repositories array when no repositories registered', async () => {
      await setupRepoManager();
      const response = await callTool(app, mcpSessionId, 'list_repositories', {}, nextId++);
      const data = parseToolResult(response) as { repositories: unknown[] };
      expect(response.result?.isError).toBeUndefined();
      expect(data.repositories).toEqual([]);
    });

    it('should return repository info with id, name, and description', async () => {
      // Need to set up memfs with the repo path for RepositoryManager to load it
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      // Mock getRemoteUrl to return a known URL
      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');

      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
        description: 'A test repository for unit tests',
      }]);

      const response = await callTool(app, mcpSessionId, 'list_repositories', {}, nextId++);
      const data = parseToolResult(response) as {
        repositories: Array<Record<string, unknown>>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repositories).toHaveLength(1);
      expect(data.repositories[0].id).toBe('repo-1');
      expect(data.repositories[0].name).toBe('my-repo');
      expect(data.repositories[0].remoteUrl).toBe('git@github.com:owner/repo.git');
      expect(data.repositories[0].description).toBe('A test repository for unit tests');
    });

    it('should not expose path, setupCommand, or envVars', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');

      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
      }]);

      const response = await callTool(app, mcpSessionId, 'list_repositories', {}, nextId++);
      const data = parseToolResult(response) as {
        repositories: Array<Record<string, unknown>>;
      };

      for (const repo of data.repositories) {
        expect(repo).not.toHaveProperty('path');
        expect(repo).not.toHaveProperty('setupCommand');
        expect(repo).not.toHaveProperty('envVars');
      }
    });
  });

  // ===========================================================================
  // update_repository
  // ===========================================================================

  describe('update_repository', () => {
    async function setupRepoManager(repos: Array<{
      id: string;
      name: string;
      path: string;
      description?: string | null;
      setupCommand?: string | null;
      cleanupCommand?: string | null;
      pauseCommand?: string | null;
      resumeCommand?: string | null;
      envVars?: string | null;
      defaultAgentId?: string | null;
    }> = []): Promise<void> {
      const db = getDatabase();
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      for (const repo of repos) {
        await sqliteRepoRepo.save({
          ...repo,
          createdAt: new Date().toISOString(),
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        });
      }
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });
      await remountMcpApp();
    }

    beforeEach(() => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
    });

    it('should persist a single-field update and expose it via the response', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
        description: 'initial description',
      }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        setupCommand: 'bun install',
      }, nextId++);
      const data = parseToolResult(response) as {
        repository?: Record<string, unknown>;
        error?: string;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repository).toBeDefined();
      expect(data.repository!.id).toBe('repo-1');
      expect(data.repository!.name).toBe('my-repo');
      expect(data.repository!.setupCommand).toBe('bun install');

      // Persisted via RepositoryManager
      const stored = repositoryManager.getRepository('repo-1');
      expect(stored?.setupCommand).toBe('bun install');

      // list_repositories still shows the repo unchanged in id/name/description
      const listResponse = await callTool(app, mcpSessionId, 'list_repositories', {}, nextId++);
      const listData = parseToolResult(listResponse) as {
        repositories: Array<Record<string, unknown>>;
      };
      expect(listData.repositories).toHaveLength(1);
      expect(listData.repositories[0].id).toBe('repo-1');
      expect(listData.repositories[0].name).toBe('my-repo');
      expect(listData.repositories[0].description).toBe('initial description');
    });

    it('should not clobber other fields when a single field is updated', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
        description: 'orig description',
      }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        setupCommand: 'echo x',
      }, nextId++);
      const data = parseToolResult(response) as {
        repository?: Record<string, unknown>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repository!.description).toBe('orig description');
      expect(data.repository!.setupCommand).toBe('echo x');

      const stored = repositoryManager.getRepository('repo-1');
      expect(stored?.description).toBe('orig description');
      expect(stored?.setupCommand).toBe('echo x');
    });

    it('should return a structured MCP tool error for an unknown repositoryId', async () => {
      await setupRepoManager();

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'nonexistent-id',
        setupCommand: 'bun install',
      }, nextId++);
      const data = parseToolResult(response) as { error?: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('nonexistent-id');
    });

    it('renames the display name (trimmed) and returns it in the result', async () => {
      await setupRepoManager([{ id: 'repo-1', name: 'my-repo', path: TEST_REPO_PATH }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        name: '  Renamed Repo  ',
      }, nextId++);
      const data = parseToolResult(response) as { repository?: Record<string, unknown> };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repository!.name).toBe('Renamed Repo');
      expect(repositoryManager.getRepository('repo-1')?.name).toBe('Renamed Repo');
      // The directory path is untouched by a rename.
      expect(repositoryManager.getRepository('repo-1')?.path).toBe(TEST_REPO_PATH);
    });

    it('leaves the stored name unchanged when name is omitted', async () => {
      await setupRepoManager([{ id: 'repo-1', name: 'my-repo', path: TEST_REPO_PATH }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        description: 'only this',
      }, nextId++);

      const data = parseToolResult(response) as { repository?: Record<string, unknown> };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repository!.description).toBe('only this');
      expect(repositoryManager.getRepository('repo-1')?.description).toBe('only this');
      expect(repositoryManager.getRepository('repo-1')?.name).toBe('my-repo');
    });

    for (const [label, name] of [
      ['an empty string', ''],
      ['a whitespace-only string', '   '],
      ['101 characters after trim', ` ${'a'.repeat(101)} `],
      ['a control character', 'bad\u0007name'],
      ['null', null],
    ] as const) {
      it(`rejects ${label} as the name, writes nothing, and leaves the stored name unchanged`, async () => {
        await setupRepoManager([{ id: 'repo-1', name: 'my-repo', path: TEST_REPO_PATH, description: 'keep' }]);

        const response = await callTool(app, mcpSessionId, 'update_repository', {
          repositoryId: 'repo-1',
          name,
          // A valid sibling field: nothing may be written when the name is invalid.
          description: 'must not be written',
        }, nextId++);

        expect(response.result?.isError ?? response.error !== undefined).toBeTruthy();
        const stored = repositoryManager.getRepository('repo-1');
        expect(stored?.name).toBe('my-repo');
        expect(stored?.description).toBe('keep');
      });
    }

    it('accepts a 100-character name (boundary) and rejects 101', async () => {
      await setupRepoManager([{ id: 'repo-1', name: 'my-repo', path: TEST_REPO_PATH }]);

      const ok = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        name: 'a'.repeat(100),
      }, nextId++);
      expect(ok.result?.isError).toBeUndefined();
      expect(repositoryManager.getRepository('repo-1')?.name).toBe('a'.repeat(100));

      const tooLong = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        name: 'b'.repeat(101),
      }, nextId++);
      expect(tooLong.result?.isError).toBe(true);
      expect(repositoryManager.getRepository('repo-1')?.name).toBe('a'.repeat(100));
    });

    it('should persist all provided fields in a multi-field update', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
      }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        setupCommand: 'bun install',
        cleanupCommand: 'bun run cleanup',
        description: 'updated description',
      }, nextId++);
      const data = parseToolResult(response) as {
        repository?: Record<string, unknown>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.repository!.setupCommand).toBe('bun install');
      expect(data.repository!.cleanupCommand).toBe('bun run cleanup');
      expect(data.repository!.description).toBe('updated description');

      const stored = repositoryManager.getRepository('repo-1');
      expect(stored?.setupCommand).toBe('bun install');
      expect(stored?.cleanupCommand).toBe('bun run cleanup');
      expect(stored?.description).toBe('updated description');
    });

    it('should persist, echo, and clear pauseCommand and resumeCommand', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
        setupCommand: 'keep me',
      }]);

      const setResponse = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        pauseCommand: 'docker compose stop',
        resumeCommand: 'docker compose start',
      }, nextId++);
      const setData = parseToolResult(setResponse) as { repository?: Record<string, unknown> };

      expect(setResponse.result?.isError).toBeUndefined();
      expect(setData.repository!.pauseCommand).toBe('docker compose stop');
      expect(setData.repository!.resumeCommand).toBe('docker compose start');
      expect(repositoryManager.getRepository('repo-1')?.pauseCommand).toBe('docker compose stop');
      expect(repositoryManager.getRepository('repo-1')?.resumeCommand).toBe('docker compose start');
      // Untouched siblings keep their value.
      expect(repositoryManager.getRepository('repo-1')?.setupCommand).toBe('keep me');

      const clearResponse = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        pauseCommand: null,
        resumeCommand: '',
      }, nextId++);
      const clearData = parseToolResult(clearResponse) as { repository?: Record<string, unknown> };

      expect(clearData.repository!.pauseCommand).toBeNull();
      expect(clearData.repository!.resumeCommand).toBeNull();
      expect(repositoryManager.getRepository('repo-1')?.pauseCommand ?? null).toBeNull();
      expect(repositoryManager.getRepository('repo-1')?.resumeCommand ?? null).toBeNull();
    });

    it('should persist envVars but not echo it in the response (v1 parity with REST + secret-read gate)', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
      }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        envVars: 'FOO=bar',
      }, nextId++);
      const data = parseToolResult(response) as {
        repository?: Record<string, unknown>;
      };

      expect(response.result?.isError).toBeUndefined();
      // envVars must not be echoed back — that would create a read channel
      // for stored plaintext secrets via an arbitrary write call.
      expect(data.repository).not.toHaveProperty('envVars');

      // Persisted correctly at the storage layer.
      const stored = repositoryManager.getRepository('repo-1');
      expect(stored?.envVars).toBe('FOO=bar');
    });

    it('should treat an empty string as a request to clear the field', async () => {
      await setupRepoManager([{
        id: 'repo-1',
        name: 'my-repo',
        path: TEST_REPO_PATH,
        description: 'to be cleared',
      }]);

      const response = await callTool(app, mcpSessionId, 'update_repository', {
        repositoryId: 'repo-1',
        description: '',
      }, nextId++);
      const data = parseToolResult(response) as {
        repository?: Record<string, unknown>;
      };

      expect(response.result?.isError).toBeUndefined();
      // Response uses `?? undefined` on description; empty string cleared -> undefined
      expect(data.repository!.description).toBeUndefined();

      const stored = repositoryManager.getRepository('repo-1');
      expect(stored?.description).toBeNull();
    });
  });

  // ===========================================================================
  // set_orchestrator_session / clear_orchestrator_session
  //
  // Deep coverage (happy path add/add-second/remove, no-holder-check) lives
  // in the dedicated orchestrator-session-designation.test.ts, which uses a
  // real SqliteSessionRepository so `repository_orchestrator_sessions`'s FK
  // to `sessions.id` (migration v41) is satisfiable. This file's
  // SessionManager uses JsonSessionRepository (see remountMcpApp above), so
  // the tests here are limited to paths that reject BEFORE the
  // FK-constrained write.
  // ===========================================================================

  describe('set_orchestrator_session / clear_orchestrator_session', () => {
    it('set_orchestrator_session rejects an unknown sessionId', async () => {
      const response = await callTool(app, mcpSessionId, 'set_orchestrator_session', { sessionId: 'does-not-exist' }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('does-not-exist');
    });

    it('clear_orchestrator_session rejects a quick session (no repositoryId)', async () => {
      const session = await sessionManager.createSession({ type: 'quick', locationPath: TEST_REPO_PATH });

      const response = await callTool(app, mcpSessionId, 'clear_orchestrator_session', { sessionId: session.id }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('has no repository');
    });
  });

  // ===========================================================================
  // list_sessions
  // ===========================================================================

  describe('list_sessions', () => {
    it('returns managedByConfig for a declared session only, live or paused, here and in get_session_status', async () => {
      const managed = new Set<string>();
      const isManagedSession = (id: string) => managed.has(id);
      sessionManager = await createSessionManager({ isManagedSession });
      await registerTestRepo();
      const create = async (worktreeId: string) => {
        vol.mkdirSync(`/test/${worktreeId}`, { recursive: true });
        const session = await sessionManager.createSession(
          { type: 'worktree', locationPath: `/test/${worktreeId}`, repositoryId: 'repo-1', worktreeId, agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        return session.id;
      };
      const live = await create('managed-live');
      const paused = await create('managed-paused');
      const byHand = await create('by-hand-live');
      const byHandPaused = await create('by-hand-paused');
      managed.add(live).add(paused);
      await sessionManager.pauseSession(paused, 'user');
      await sessionManager.pauseSession(byHandPaused, 'user');

      const list = parseToolResult(
        await callTool(app, mcpSessionId, 'list_sessions', { includePaused: true }, nextId++),
      ) as { sessions: Array<{ id: string; managedByConfig?: boolean }> };
      const statuses = new Map<string, { managedByConfig?: boolean }>();
      for (const sessionId of [live, paused, byHand, byHandPaused]) {
        const response = await callTool(app, mcpSessionId, 'get_session_status', { sessionId }, nextId++);
        statuses.set(sessionId, parseToolResult(response) as { managedByConfig?: boolean });
      }

      for (const [sessionId, expected] of [[live, true], [paused, true], [byHand, false], [byHandPaused, false]] as const) {
        const item = list.sessions.find((s) => s.id === sessionId)!;
        for (const answer of [item, statuses.get(sessionId)!]) {
          expect('managedByConfig' in answer).toBe(expected);
          expect(answer.managedByConfig).toBe(expected ? true : undefined);
        }
      }
    });

    it('should return empty sessions array when no sessions exist', async () => {
      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: unknown[] };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessions).toEqual([]);
    });

    it('should return session info after creating a session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: Array<{ id: string; type: string; status: string; workers: unknown[] }> };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessions).toHaveLength(1);
      expect(data.sessions[0].id).toBe(session.id);
      expect(data.sessions[0].type).toBe('quick');
      expect(data.sessions[0].status).toBe('active');
      expect(data.sessions[0].workers.length).toBeGreaterThan(0);
    });

    it('should return multiple sessions', async () => {
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path1',
        agentId: 'claude-code',
      });
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path2',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: unknown[] };

      expect(data.sessions).toHaveLength(2);
    });

    it('should include worktreeId for worktree sessions', async () => {
      await registerTestRepo();
      await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: Array<{ worktreeId?: string }> };

      expect(data.sessions[0].worktreeId).toBe('feature-branch');
    });

    it('should include repositoryId and repositoryName for worktree sessions', async () => {
      await registerTestRepo();
      await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as {
        sessions: Array<{ repositoryId?: string; repositoryName?: string; type: string }>;
      };

      expect(data.sessions[0].repositoryId).toBe('repo-1');
      expect(data.sessions[0].repositoryName).toBeDefined();
    });

    it('should not include repositoryId for quick sessions', async () => {
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as {
        sessions: Array<{ repositoryId?: string }>;
      };

      expect(data.sessions[0].repositoryId).toBeUndefined();
    });

    it('should include createdBy and createdByUsername for an owned session', async () => {
      await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'owner-alice-id' },
      );

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as {
        sessions: Array<{ createdBy?: string; createdByUsername?: string | null }>;
      };

      expect(data.sessions[0].createdBy).toBe('owner-alice-id');
      expect(data.sessions[0].createdByUsername).toBe('alice');
    });

    it('should report createdByUsername null when the owner username cannot be resolved', async () => {
      await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'owner-unknown-id' },
      );

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as {
        sessions: Array<{ createdBy?: string; createdByUsername?: string | null }>;
      };

      expect(data.sessions[0].createdBy).toBe('owner-unknown-id');
      expect(data.sessions[0].createdByUsername).toBeNull();
    });

    it('should report createdByUsername null and omit createdBy for a session with no owner', async () => {
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: Array<Record<string, unknown>> };

      expect(data.sessions[0].createdByUsername).toBeNull();
      expect('createdBy' in data.sessions[0]).toBe(false);
    });

    it('should report createdByUsername null for a legacy projection that carries neither owner field', async () => {
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      // The real projection always derives `createdByUsername` as string | null, so
      // the optional-field case (a projection written before the field existed) is
      // only reachable by handing the tool a projection without it.
      const [real] = sessionManager.getAllSessions();
      const { createdBy: _createdBy, createdByUsername: _createdByUsername, ...legacy } = real;
      const spy = jest.spyOn(sessionManager, 'getAllSessions').mockReturnValue([legacy]);
      try {
        const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
        const data = parseToolResult(response) as { sessions: Array<Record<string, unknown>> };

        expect(data.sessions[0].createdByUsername).toBeNull();
        expect('createdBy' in data.sessions[0]).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it('omits the paused key entirely from a session item when includePaused is not passed (Issue #2315: byte-identical to the pre-change shape)', async () => {
      await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: Array<Record<string, unknown>> };

      expect('paused' in data.sessions[0]).toBe(false);
      expect('pausedAt' in data.sessions[0]).toBe(false);
    });
  });

  // ===========================================================================
  // get_session_status
  // ===========================================================================

  describe('to-do tools registration', () => {
    it('advertises create_todo and list_todos in tools/list', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } };
      const names = (listBody.result?.tools ?? []).map((t) => t.name);

      expect(names).toContain('create_todo');
      expect(names).toContain('list_todos');
      expect(names).toContain('get_session_status');
    });

    it('advertises resolve_todo in tools/list, beside list_todos', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } };
      const names = (listBody.result?.tools ?? []).map((t) => t.name);

      expect(names).toContain('resolve_todo');
      expect(names).toContain('list_todos');
    });

    it('advertises comment_todo in tools/list with id, text, sessionId and workerId, beside resolve_todo', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
      };
      const tools = listBody.result?.tools ?? [];

      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['comment_todo', 'resolve_todo']));
      expect(Object.keys(tools.find((t) => t.name === 'comment_todo')?.inputSchema?.properties ?? {}).sort()).toEqual([
        'id',
        'sessionId',
        'text',
        'workerId',
      ]);
    });

    it('advertises reply_to_inbound_webhook in tools/list with deliveryId, body, replyId and sessionId, and a description that promises no secret or signature', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> };
      };
      const tool = (listBody.result?.tools ?? []).find((t) => t.name === 'reply_to_inbound_webhook');

      expect(tool).toBeDefined();
      expect(Object.keys(tool?.inputSchema?.properties ?? {}).sort()).toEqual(['body', 'deliveryId', 'replyId', 'sessionId']);
      expect(tool?.description).toContain('delivery_id');
      expect(tool?.description).toContain('you never see a signature or a secret');
      expect(tool?.description).not.toMatch(/returns? (the |a )?(signature|secret)/i);
    });

    it('advertises adopt_todo in tools/list, beside resolve_todo, and list_todos describes its global flag', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> };
      };
      const tools = listBody.result?.tools ?? [];

      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['adopt_todo', 'resolve_todo']));
      // The compare-and-set covers the session and the worker: a lost race is a refusal, not a silent overwrite.
      expect(tools.find((t) => t.name === 'adopt_todo')?.description).toContain('moved while you were adopting it');
      expect(Object.keys(tools.find((t) => t.name === 'adopt_todo')?.inputSchema?.properties ?? {}).sort()).toEqual([
        'id',
        'sessionId',
        'statedBy',
        'statement',
        'workerId',
      ]);
      expect(Object.keys(tools.find((t) => t.name === 'list_todos')?.inputSchema?.properties ?? {})).toContain('global');
    });
  });

  describe('get_session_status', () => {
    it('states that it describes workers, not processes, and points at list_processes for a missing exit notice', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string; description?: string }> };
      };
      const tool = listBody.result?.tools?.find((t) => t.name === 'get_session_status');

      expect(tool?.description).toContain(
        "It describes workers, not processes: a running run_process is not visible here. Process output and the exit notice arrive as new turns; if the exit notice has not arrived by the process's timeout, call list_processes once instead of polling this tool.",
      );
    });

    it('should return session info for an existing session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        title: 'Test Session',
      });

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        sessionId: string;
        status: string;
        title: string;
        paused: boolean;
        workers: Array<{ id: string; type: string; activityState: string }>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessionId).toBe(session.id);
      expect(data.status).toBe('active');
      expect(data.title).toBe('Test Session');
      // Issue #2315: a live session's answer gains paused:false.
      expect(data.paused).toBe(false);
      expect(data.workers.length).toBeGreaterThan(0);
    });

    it('should return error for non-existent session', async () => {
      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: 'non-existent-id',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Session not found');
    });

    it('should include worktreeId for worktree sessions', async () => {
      await registerTestRepo();
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { worktreeId?: string };

      expect(data.worktreeId).toBe('feature-branch');
    });

    it('should include repositoryId and repositoryName for worktree sessions', async () => {
      await registerTestRepo();
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/worktree',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        repositoryId?: string;
        repositoryName?: string;
      };

      expect(data.repositoryId).toBe('repo-1');
      expect(data.repositoryName).toBeDefined();
    });

    it('should report worker activity states', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        workers: Array<{ id: string; type: string; activityState: string }>;
      };

      // Agent workers should have an activity state
      const agentWorker = data.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      expect(agentWorker!.activityState).toBeDefined();
    });

    it('should report embedded-agent worker activity state (Issue #1128)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      expect(embeddedWorker).toBeDefined();

      // Simulate a loop-emitted activityState update (see
      // worker-lifecycle-manager.ts getWorkerActivityState, which reads this
      // field directly for embedded-agent workers instead of going through
      // ActivityDetector).
      const internalWorker = sessionManager.getWorker(session.id, embeddedWorker!.id)!;
      expect(internalWorker).toBeDefined();
      expect(internalWorker.type).toBe('embedded-agent');
      if (internalWorker.type === 'embedded-agent') {
        internalWorker.activityState = 'active';
      }

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        workers: Array<{ id: string; type: string; activityState: string }>;
      };

      const embeddedAgentWorker = data.workers.find((w) => w.type === 'embedded-agent');
      expect(embeddedAgentWorker).toBeDefined();
      expect(embeddedAgentWorker!.activityState).toBe('active');
    });

    it('reports mcpServers for an embedded-agent worker that has discovered pairs (epic #1636 Phase 5 PR-3a)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      expect(embeddedWorker).toBeDefined();

      const internalWorker = sessionManager.getWorker(session.id, embeddedWorker!.id)!;
      expect(internalWorker.type).toBe('embedded-agent');
      if (internalWorker.type === 'embedded-agent') {
        internalWorker.mcpServers = [
          { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' },
        ];
      }

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        workers: Array<{
          id: string;
          type: string;
          mcpServers?: Array<{ name: string; scope: string; hash?: string; decision?: string }>;
        }>;
      };

      const embeddedAgentWorker = data.workers.find((w) => w.type === 'embedded-agent');
      expect(embeddedAgentWorker).toBeDefined();
      expect(embeddedAgentWorker!.mcpServers).toEqual([
        { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' },
      ]);
    });

    it('carries no mcpServers key at all for a PTY worker (epic #1636 Phase 5 PR-3a)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        workers: Array<Record<string, unknown>>;
      };

      const agentWorker = data.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      expect('mcpServers' in agentWorker!).toBe(false);
    });

    it('reports activated per worker, false for an agent worker after an unexpected exit', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      type Listed = Array<{ type: string; activated?: boolean }>;
      const read = async () => {
        const status = await callTool(app, mcpSessionId, 'get_session_status', { sessionId: session.id }, nextId++);
        const list = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
        const agentOf = (workers: Listed) => workers.find((w) => w.type === 'agent')!;
        const rest = sessionManager.getSession(session.id)!.workers;
        return {
          status: agentOf((parseToolResult(status) as { workers: Listed }).workers).activated,
          list: agentOf((parseToolResult(list) as { sessions: Array<{ workers: Listed }> }).sessions[0].workers).activated,
          rest: agentOf(rest as Listed).activated,
          gitDiff: (parseToolResult(status) as { workers: Listed }).workers.filter((w) => w.type === 'git-diff'),
        };
      };

      expect(await read()).toMatchObject({ status: true, list: true, rest: true });

      ptyFactory.instances[0].simulateExit(1);

      const after = await read();
      expect(after).toMatchObject({ status: false, list: false, rest: false });
      expect(after.gitDiff.length).toBeGreaterThan(0);
      for (const worker of after.gitDiff) expect('activated' in worker).toBe(false);
    });

    it('should report terminated worker when PTY has exited', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Simulate PTY exit for the agent worker
      const agentPty = ptyFactory.instances[0];
      expect(agentPty).toBeDefined();
      agentPty.simulateExit(0);

      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        workers: Array<{ id: string; type: string; activityState: string }>;
      };

      // After PTY exit, the activity state should reflect the terminated state
      const agentWorker = data.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      // ActivityDetector is disposed on exit, so getWorkerActivityState returns undefined
      // which mapWorkers converts to 'unknown'
      expect(agentWorker!.activityState).toBeDefined();
    });
  });

  // ===========================================================================
  // send_session_message
  // ===========================================================================

  describe('a plain terminal worker is never a notification target', () => {
    it.each([
      ['create_timer', { intervalSeconds: 60, action: 'Check CI' }, 'cannot receive notifications'],
      ['create_conditional_wakeup', { intervalSeconds: 60, conditionScript: 'true', onTrueMessage: 'met' }, 'cannot receive notifications'],
      ['run_process', { command: 'echo hello' }, 'cannot receive notifications'],
      ['send_session_message', { content: 'hello' }, 'cannot receive inbound messages'],
    ])('%s refuses it', async (tool, args, refusal) => {
      const session = await sessionManager.createSession({ type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' });
      const terminal = (await sessionManager.createWorker(session.id, { type: 'terminal', name: 'Shell' }))!;
      const target = tool === 'send_session_message'
        ? { toSessionId: session.id, toWorkerId: terminal.id, fromSessionId: 'test-sender' }
        : { sessionId: session.id, workerId: terminal.id };

      const response = await callTool(app, mcpSessionId, tool, { ...target, ...args }, nextId++);

      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(
        `Worker ${terminal.id} in session ${session.id} ${refusal}: requires an agent or embedded-agent worker`,
      );
      expect(timerManager.listTimers(session.id)).toHaveLength(0);
    });
  });

  // ===========================================================================
  // send_session_message
  // ===========================================================================

  describe('send_session_message', () => {
    it('should return error when target session does not exist', async () => {
      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: 'non-existent',
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toBe('Session non-existent not found');
    });

    it('should return error when explicit worker does not exist in target session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: 'non-existent-worker',
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain(`Worker non-existent-worker not found in session ${session.id}`);
    });

    it('should return error when explicit toWorkerId targets a git-diff worker', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Find the git-diff worker created by default
      const gitDiffWorker = session.workers.find((w) => w.type === 'git-diff');
      expect(gitDiffWorker).toBeDefined();

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: gitDiffWorker!.id,
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('requires an agent or embedded-agent worker');
    });

    it('should return error when session has no agent workers', async () => {
      // Create a session (which creates an agent worker and a git-diff worker by default)
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Delete the default agent worker so only the git-diff worker remains
      const agentWorker = session.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      await sessionManager.deleteWorker(session.id, agentWorker!.id);

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toBe(`Session ${session.id} has no agent workers`);
    });

    it('should return error when multiple agent workers exist without explicit toWorkerId', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Add a second agent worker
      await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code-builtin',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('has multiple agent workers');
      expect(data.error).toContain('Specify toWorkerId explicitly');
      expect(data.error).toContain('Use get_session_status to discover available workers');
    });

    it('should auto-resolve single agent worker when toWorkerId is omitted', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'task completed successfully',
        fromSessionId: senderSession.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { messageId: string; path: string };
      expect(data.messageId).toBeDefined();
      expect(data.path).toBeDefined();
    });

    it('should write message file content to disk', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const messageContent = JSON.stringify({ status: 'completed', summary: 'All tests pass' });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: messageContent,
        fromSessionId: senderSession.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { messageId: string; path: string };

      // Verify file exists and has correct content
      const fileContent = vol.readFileSync(data.path, 'utf-8');
      expect(fileContent).toBe(messageContent);
    });

    it('should send PTY notification with internal:message format', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      // The target agent worker's PTY is the first instance created
      const mockPty = ptyFactory.instances[0];
      expect(mockPty).toBeDefined();

      await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'check this out',
        fromSessionId: senderSession.id,
      }, nextId++);

      // Verify PTY received the inbound:message notification
      const allWritten = mockPty.writtenData.join('');
      expect(allWritten).toContain('[internal:message]');
      expect(allWritten).toContain('source=session');
      expect(allWritten).toContain(`from=${senderSession.id}`);
      expect(allWritten).toContain('intent=triage');
    });

    // Issue #1358: a titleless sender's notification summary must never show
    // a raw session UUID -- describeSessionForNotification's label
    // precedence (title -> worktreeId -> 'quick session'), always suffixed
    // with a short id, verified at the one shared `summary` template via
    // the PTY-delivered notification text.
    describe('notification summary sender label (Issue #1358)', () => {
      it('the server\'s own session message labels the same sender as this tool does', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const sender = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
          title: `\x01 ${'long title '.repeat(30)}`,
        });
        const summaries: unknown[] = [];
        const deliver = sessionManager.deliverWorkerNotification.bind(sessionManager);
        const spy = spyOn(sessionManager, 'deliverWorkerNotification').mockImplementation((...args) => {
          summaries.push((args[2].fields as { summary?: string }).summary);
          return deliver(...args);
        });

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: sender.id,
        }, nextId++);
        const send = createSessionMessagePort(sessionManager, new InterSessionMessageService());
        await send({
          from: sender,
          toSessionId: session.id,
          toWorkerId: session.workers.find((w) => w.type === 'agent')!.id,
          content: 'done',
        });
        spy.mockRestore();

        expect(summaries).toHaveLength(2);
        expect(summaries[0]).toContain('long title');
        expect(summaries[1]).toBe(summaries[0]);
      });

      it('uses the title, not the branch, when a worktree sender has a title', async () => {
        await registerTestRepo();
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: '/test/sender-worktree',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
          title: 'Fix the login bug',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session Fix the login bug (${senderSession.id.slice(0, 8)})`,
        );
        expect(allWritten).not.toContain('feature-branch');
      });

      it('falls back to the branch name for a titleless worktree sender', async () => {
        await registerTestRepo();
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: '/test/sender-worktree',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session feature-branch (${senderSession.id.slice(0, 8)})`,
        );
      });

      it('falls back to the literal "quick session" for a titleless quick sender', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/sender-path',
          agentId: 'claude-code',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session quick session (${senderSession.id.slice(0, 8)})`,
        );
        expect(allWritten).not.toContain(`Message from session ${senderSession.id}`);
      });

      it('treats an empty-string title as unset, falling back like a titleless sender', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/sender-path',
          agentId: 'claude-code',
          title: '',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session quick session (${senderSession.id.slice(0, 8)})`,
        );
      });

      // CodeRabbit (PR #1884, discussion_r4227654231): a title made only of
      // control characters survives `.trim()` as non-empty, then strips
      // down to '' if sanitize runs AFTER the emptiness test -- producing a
      // blank label instead of falling through to the branch/quick-session
      // fallback. Sanitize-then-test is what this guards.
      it('treats a control-character-only title as unset, falling back like a titleless sender', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/sender-path',
          agentId: 'claude-code',
          title: '\x01',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session quick session (${senderSession.id.slice(0, 8)})`,
        );
      });

      // CodeRabbit (PR #1884, discussion_r4227654237): the worktree-branch
      // fallback must be sanitized too -- POST /api/sessions accepts any
      // nonempty worktreeId, and a non-git location skips branch
      // reconciliation, so control characters can reach a worktree
      // session's worktreeId and from there the notification summary.
      //
      // Verified against the EMBEDDED delivery surface, not PTY: the PTY
      // branch's written text is composed via buildPtyNotificationText,
      // which runs every field (including summary) through
      // formatFieldValue's own control-char strip regardless of this
      // function's sanitization -- a PTY-observed assertion here would
      // pass even with no fix, because the PTY layer masks the defect. The
      // embedded surface's persisted `notification.summary` comes from
      // extractNotificationSummary reading `params.fields.summary`
      // directly, with no such stripping -- this function's own
      // sanitization is the only thing protecting it.
      it('strips a control character out of the branch name for a titleless worktree sender (embedded surface)', async () => {
        await registerTestRepo();
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        const embeddedWorker = await sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
        });
        expect(embeddedWorker).toBeDefined();

        const senderSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: '/test/sender-worktree',
          repositoryId: 'repo-1',
          worktreeId: 'feature\x01-branch',
          agentId: 'claude-code',
        });

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          toWorkerId: embeddedWorker!.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const history = await sessionManager.getWorkerOutputHistory(session.id, embeddedWorker!.id, 0);
        expect(history).not.toBeNull();
        const persistedUserMessage = (history!.data as string)
          .split('\n')
          .filter((line: string) => line.length > 0)
          .map((line: string) => JSON.parse(line) as { type: string; notification?: { kind: string; summary?: string } })
          .find((event) => event.type === 'user-message');
        expect(persistedUserMessage?.notification?.summary).toBe(
          `Message from session feature-branch (${senderSession.id.slice(0, 8)})`,
        );

        const deactivatePromise = sessionManager.deactivateEmbeddedAgentWorker(session.id, embeddedWorker!.id);
        fakeEmbeddedSpawn.simulateExit(0);
        await deactivatePromise;
      });

      it('falls back to "quick session" when a titleless worktree sender\'s branch is only control characters', async () => {
        await registerTestRepo();
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: '/test/sender-worktree',
          repositoryId: 'repo-1',
          worktreeId: '\x01\x02',
          agentId: 'claude-code',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session quick session (${senderSession.id.slice(0, 8)})`,
        );
      });

      // Issue #1885: sanitizeLabelCandidate now routes through the shared
      // stripControlChars export from lib/pty-notification.ts rather than a
      // local copy. This byte is from the Unicode C1 range (\x9b, the 8-bit
      // CSI), a range the pre-#1885 local copy also stripped -- added to
      // exercise the shared helper end-to-end through this surface without
      // editing any of the #1358 tests above.
      it('strips a C1-range control character out of a titleless worktree sender\'s branch name', async () => {
        await registerTestRepo();
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: '/test/sender-worktree',
          repositoryId: 'repo-1',
          worktreeId: 'feature\x9b-branch',
          agentId: 'claude-code',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'done',
          fromSessionId: senderSession.id,
        }, nextId++);

        const allWritten = mockPty.writtenData.join('');
        expect(allWritten).toContain(
          `Message from session feature-branch (${senderSession.id.slice(0, 8)})`,
        );
      });
    });

    it('should split notification text and Enter keystroke into separate writes with delay', async () => {
      jest.useFakeTimers();
      try {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const senderSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/sender-path',
          agentId: 'claude-code',
        });

        const mockPty = ptyFactory.instances[0];
        expect(mockPty).toBeDefined();

        // Clear any writes from session creation
        mockPty.writtenData.length = 0;

        await callTool(app, mcpSessionId, 'send_session_message', {
          toSessionId: session.id,
          content: 'split test',
          fromSessionId: senderSession.id,
        }, nextId++);

        // Before the timer fires, notification text + reply instructions should be written
        expect(mockPty.writtenData).toHaveLength(2);
        expect(mockPty.writtenData[0]).toContain('[internal:message]');
        expect(mockPty.writtenData[0]).not.toContain('\r');
        // The notification text should NOT end with \n (no trailing newline)
        expect(mockPty.writtenData[0].endsWith('\n')).toBe(false);
        expect(mockPty.writtenData[1]).toContain('[Reply Instructions]');
        expect(mockPty.writtenData[1]).toContain(senderSession.id);

        // Advance past the 150ms delay
        jest.advanceTimersByTime(150);

        // Now the Enter keystroke should have been sent as a third write
        expect(mockPty.writtenData).toHaveLength(3);
        expect(mockPty.writtenData[2]).toBe('\r');
      } finally {
        jest.useRealTimers();
      }
    });

    it('should include reply instructions in PTY notification', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const mockPty = ptyFactory.instances[0];
      expect(mockPty).toBeDefined();

      await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'need your help',
        fromSessionId: senderSession.id,
      }, nextId++);

      // With login shell sentinel: writtenData[0] = agent command,
      // [1] = notification, [2] = reply instructions.
      const replyInstructions = mockPty.writtenData[2];
      expect(replyInstructions).toContain('[Reply Instructions]');
      expect(replyInstructions).toContain(`toSessionId: ${senderSession.id}`);
      expect(replyInstructions).toContain('AGENT_CONSOLE_SESSION_ID');
    });

    it('should include sender session title in notification summary', async () => {
      // Create sender session with a title
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
        title: 'Backend Auth Task',
      });

      // Create target session
      const targetSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/target-path',
        agentId: 'claude-code',
      });

      await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: targetSession.id,
        content: 'auth fix is done',
        fromSessionId: senderSession.id,
      }, nextId++);

      // Check all PTY instances for the notification containing the sender's title
      const allPtyWrites = ptyFactory.instances
        .map((p) => p.writtenData.join(''))
        .join('|||');
      expect(allPtyWrites).toContain('Backend Auth Task');
    });

    it('should succeed with explicit toWorkerId targeting', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const agentWorker = session.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: agentWorker!.id,
        content: 'explicit target message',
        fromSessionId: senderSession.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { messageId: string; path: string };
      expect(data.messageId).toContain(senderSession.id);
      expect(data.path).toBeDefined();

      // Verify file content
      const fileContent = vol.readFileSync(data.path, 'utf-8');
      expect(fileContent).toBe('explicit target message');
    });

    it('should return error when message content exceeds size limit', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const oversizedContent = 'x'.repeat(64 * 1024 + 1);

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: oversizedContent,
        fromSessionId: senderSession.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Message content too large');
    });

    it('should resolve target path via SessionManager (uses persisted slug, not display name)', async () => {
      // Register a repository. SessionManager resolves the session's data
      // path via repositoryLookup.getRepositorySlug -> RepositoryManager's
      // deriveRepositorySlug-backed derivation (Issue #1300), NOT the
      // repository's display name. Pin the mocked derivation to 'test-repo'
      // so this test can assert the resolved path independent of what the
      // derivation itself returns (that behavior is covered by
      // git.test.ts's deriveRepositorySlug suite and
      // repository-manager.test.ts's getRepositorySlug suite). Send a
      // message to a worktree session and verify the message file path
      // lands under the repository scope dir, not the `_quick/` fallback
      // that the previous implementation would have produced.
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('test-repo'));
      await registerTestRepo('repo-1', 'test-repo', '/test/repo');

      const targetSession = await sessionManager.createSession({
        type: 'worktree',
        repositoryId: 'repo-1',
        worktreeId: 'wt-1',
        locationPath: '/test/repo',
        agentId: 'claude-code',
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: targetSession.id,
        content: 'hello worktree',
        fromSessionId: senderSession.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { messageId: string; path: string };
      // Path must be rooted under the repository scope, not _quick.
      expect(data.path).toContain(`${TEST_CONFIG_DIR}/repositories/test-repo/messages/`);
      expect(data.path).not.toContain(`${TEST_CONFIG_DIR}/_quick/`);
    });

    // Regression test for Issue #690 — non-existent fromSessionId rejected.
    // Before the defense-in-depth fix, the server accepted any string and the
    // resulting message recorded a session id that the receiver could not reply to.
    it('should return error when fromSessionId does not reference an existing session', async () => {
      const targetSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: targetSession.id,
        content: 'this should be rejected',
        // Plausible-looking but unknown sender id (the bug observed in production
        // recorded ids that passed the regex validator but did not exist).
        fromSessionId: 'e8094e4c-8de0-43ce-8c41-6b82b9e7ed31',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Sender session');
      expect(data.error).toContain('e8094e4c-8de0-43ce-8c41-6b82b9e7ed31');
      expect(data.error).toContain('not found');

      // No PTY notification should have been delivered — the message must not
      // be persisted at all when the sender id is invalid.
      const allPtyWrites = ptyFactory.instances
        .map((p) => p.writtenData.join(''))
        .join('|||');
      expect(allPtyWrites).not.toContain('[internal:message]');
      expect(allPtyWrites).not.toContain('e8094e4c-8de0-43ce-8c41-6b82b9e7ed31');
    });

    it('should return validation error when fromSessionId is omitted', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        content: 'no sender info',
        // fromSessionId is intentionally omitted
      }, nextId++);

      // The MCP SDK validates parameters via zod schema and returns a JSON-RPC error
      // when required parameters are missing
      if (response.error) {
        // JSON-RPC level error
        expect(response.error).toBeDefined();
      } else {
        // Or the tool handler catches it and returns isError
        expect(response.result?.isError).toBe(true);
      }
    });
  });

  describe('send_session_message: embedded-agent target (Issue #1260 PR-2)', () => {
    // Polarity requirement (self-pass, see Issue #1260 PR-2 AC): against the
    // pre-fix implementation (isPtyBackedWorker-only gate), the first test
    // below fails at `expect(response.result?.isError).toBeUndefined()`
    // because the tool rejects with 'cannot receive inbound messages:
    // requires a PTY-backed worker (agent/terminal)' -- verified manually by
    // stashing the production diff and re-running this file (see PR body).

    it('should succeed with explicit toWorkerId targeting a deactivated embedded-agent worker (activates + delivers the same notification template as the PTY branch)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        // createdBy is required for embedded-agent activation to mint an MCP
        // caller identity (runActivation's Step 3) -- see
        // EmbeddedAgentWorkerService's "has no createdBy" guard.
        { createdBy: 'test-user-id' },
      );
      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      expect(embeddedWorker).toBeDefined();

      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      expect(fakeEmbeddedSpawn.captured.length).toBe(0);

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: embeddedWorker!.id,
        content: 'task done',
        fromSessionId: senderSession.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      // Activated as a side effect of delivery (activate-on-delivery, Ruling B).
      expect(fakeEmbeddedSpawn.captured.length).toBe(1);

      const userMessageWrite = fakeEmbeddedSpawn.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; text?: string })
        .find((c) => c.type === 'user-message');
      expect(userMessageWrite).toBeDefined();
      // Same notification template the PTY branch writes: internal:message
      // tag, sender, message file path, and reply instructions.
      expect(userMessageWrite!.text).toContain('[internal:message]');
      expect(userMessageWrite!.text).toContain('source=session');
      expect(userMessageWrite!.text).toContain(`from=${senderSession.id}`);
      expect(userMessageWrite!.text).toContain('intent=triage');
      expect(userMessageWrite!.text).toContain('[Reply Instructions]');
      expect(userMessageWrite!.text).toContain(`toSessionId: ${senderSession.id}`);

      const data = parseToolResult(response) as { messageId: string; path: string };
      expect(userMessageWrite!.text).toContain(data.path);
      // An embedded worker that is idle (here: asleep, activated by the delivery) takes the message.
      expect(data).toEqual({ messageId: expect.any(String), path: expect.any(String), delivery: 'delivered' } as never);

      // Issue #1351: the PERSISTED event carries a `notification` marker
      // distinguishing this system-originated send from a real user/API
      // message, with summary matching what stdin's text already asserted.
      const history = await sessionManager.getWorkerOutputHistory(session.id, embeddedWorker!.id, 0);
      expect(history).not.toBeNull();
      const persistedUserMessage = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; notification?: { kind: string; summary?: string } })
        .find((event) => event.type === 'user-message');
      expect(persistedUserMessage?.notification).toEqual({
        kind: 'internal-message',
        summary: `Message from session quick session (${senderSession.id.slice(0, 8)})`,
      });

      const deactivatePromise = sessionManager.deactivateEmbeddedAgentWorker(session.id, embeddedWorker!.id);
      fakeEmbeddedSpawn.simulateExit(0);
      await deactivatePromise;
    });

    it('should queue (not reject) a message to an embedded-agent target that is mid-turn, delivered as the next turn once the loop reports idle (Issue #1574)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        // createdBy is required for embedded-agent activation to mint an MCP
        // caller identity (runActivation's Step 3) -- see
        // EmbeddedAgentWorkerService's "has no createdBy" guard.
        { createdBy: 'test-user-id' },
      );
      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      await sessionManager.activateEmbeddedAgentWorker(session.id, embeddedWorker!.id);
      // Admit a turn that never resolves idle, so the second delivery below
      // arrives while the worker is busy.
      const first = await sessionManager.sendEmbeddedAgentUserMessage(session.id, embeddedWorker!.id, 'busy');
      expect(first.ok).toBe(true);
      expect(fakeEmbeddedSpawn.captured.length).toBe(1);
      const stdinWritesBeforeSecondSend = fakeEmbeddedSpawn.stdinWrites.length;

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: embeddedWorker!.id,
        content: 'please respond',
        fromSessionId: senderSession.id,
      }, nextId++);

      // The tool call succeeds: the busy worker refuses the stored notice, the
      // sender is told it is queued, and no re-activation was attempted.
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { messageId: string; path: string };
      expect(data).toEqual({
        messageId: expect.any(String),
        path: expect.any(String),
        delivery: 'queued',
        note: expect.any(String),
      } as never);
      expect(fakeEmbeddedSpawn.captured.length).toBe(1);
      // Not delivered yet -- still mid the first turn.
      expect(fakeEmbeddedSpawn.stdinWrites.length).toBe(stdinWritesBeforeSecondSend);

      // Resolve the first turn -> idle -> the outbox delivers the stored
      // notification as the next turn.
      fakeEmbeddedSpawn.pushLine({ v: 1, type: 'ready' });
      fakeEmbeddedSpawn.pushLine({ v: 1, type: 'state', state: 'idle' });
      await waitFor(() => fakeEmbeddedSpawn.stdinWrites.length > stdinWritesBeforeSecondSend);

      const userMessageWrites = fakeEmbeddedSpawn.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; text?: string })
        .filter((c) => c.type === 'user-message');
      expect(userMessageWrites).toHaveLength(2);
      expect(userMessageWrites[1].text).toContain('[internal:message]');
      expect(userMessageWrites[1].text).toContain(`from=${senderSession.id}`);
      expect(userMessageWrites[1].text).toContain(data.path);

      // Teardown: clear the delivered turn so afterEach's deactivate
      // isn't rejected.
      fakeEmbeddedSpawn.pushLine({ v: 1, type: 'state', state: 'idle' });
    });

    it('should fail with the marker message verbatim when embedded-agent activation fails for an enumerable reason (deleted definition)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        // createdBy is required for embedded-agent activation to mint an MCP
        // caller identity (runActivation's Step 3) -- see
        // EmbeddedAgentWorkerService's "has no createdBy" guard.
        { createdBy: 'test-user-id' },
      );
      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      // Simulate the definition being deleted between worker-creation and
      // delivery -- runActivation throws EmbeddedAgentActivationError.
      embeddedAgentDefsById.delete(TEST_EMBEDDED_AGENT_DEF.id);

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: embeddedWorker!.id,
        content: 'hello',
        fromSessionId: senderSession.id,
      }, nextId++);

      // The notice is recorded and retried by the outbox, so a refused activation is not a tool error.
      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ delivery: 'queued', note: QUEUED_NOTE });
      expect(deferredRepository.rows).toHaveLength(1);
      expect(deferredRepository.rows[0]).toMatchObject({ workerId: embeddedWorker!.id, kind: 'internal-message' });
      expect(fakeEmbeddedSpawn.captured.length).toBe(0); // never reached the spawn step
    });

    it('should fail with the generic fallback message (not the raw error) when embedded-agent activation fails for a non-marker reason', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        // createdBy is required for embedded-agent activation to mint an MCP
        // caller identity (runActivation's Step 3) -- see
        // EmbeddedAgentWorkerService's "has no createdBy" guard.
        { createdBy: 'test-user-id' },
      );
      const embeddedWorker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      const senderSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });

      fakeEmbeddedSpawn.throwOnNextSpawn = new Error(
        'ENOENT: unstructured internal detail nobody should see client-side',
      );

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: session.id,
        toWorkerId: embeddedWorker!.id,
        content: 'hello',
        fromSessionId: senderSession.id,
      }, nextId++);

      // The refusal is kept for retry, and neither the raw error nor a failure reaches the caller.
      expect(response.result?.isError).toBeUndefined();
      expect(JSON.stringify(response)).not.toContain('ENOENT');
      expect(deferredRepository.rows).toHaveLength(1);
      expect(deferredRepository.rows[0]).toMatchObject({ workerId: embeddedWorker!.id, kind: 'internal-message' });
    });

    // Regression: the pre-existing terminal-agent send_session_message tests
    // in the parent `describe('send_session_message', ...)` block above are
    // UNCHANGED by this PR (no assertion in them was modified) -- their
    // continued passing is the byte-identical-PTY-branch AC requirement.
  });

  describe('send_session_message: paused target (notification deferred to the resume digest)', () => {
    async function pausedWorktreeTarget(kind: 'agent' | 'embedded') {
      await registerTestRepo();
      vol.mkdirSync('/test/paused-target', { recursive: true });
      const target = await sessionManager.createSession(
        {
          type: 'worktree',
          locationPath: '/test/paused-target',
          repositoryId: 'repo-1',
          worktreeId: `paused-${kind}`,
          ...(kind === 'embedded'
            ? { embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id }
            : { agentId: 'claude-code' }),
        },
        { createdBy: 'test-user-id' },
      );
      const sender = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/sender-path',
        agentId: 'claude-code',
      });
      const worker = target.workers.find((w) => w.type === (kind === 'embedded' ? 'embedded-agent' : 'agent'))!;
      await sessionManager.pauseSession(target.id, 'user');
      return { target, sender, worker };
    }

    it('PTY target: the message file is written, the tool succeeds, one row is stored with the sender, and no reply instructions are written', async () => {
      const { target, sender, worker } = await pausedWorktreeTarget('agent');
      const writesBefore = ptyFactory.instances.flatMap((p) => p.writtenData).join('');

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.id,
        toWorkerId: worker.id,
        content: 'hello while paused',
        fromSessionId: sender.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { messageId: string; path: string };
      expect(data).toEqual({ messageId: expect.any(String), path: expect.any(String), delivery: 'paused', note: PAUSED_NOTE } as never);
      expect(vol.readFileSync(data.path, 'utf-8')).toBe('hello while paused');
      expect(deferredRepository.rows).toHaveLength(1);
      expect(deferredRepository.rows[0]).toMatchObject({
        sessionId: target.id,
        workerId: worker.id,
        kind: 'internal-message',
        replyToSessionId: sender.id,
        sourceId: data.path,
      });
      const writesAfter = ptyFactory.instances.flatMap((p) => p.writtenData).join('');
      expect(writesAfter).toBe(writesBefore);
      expect(writesAfter).not.toContain('[Reply Instructions]');
    });

    it('embedded target: the tool succeeds, one row is stored, and the dormant worker is not activated', async () => {
      const { target, sender, worker } = await pausedWorktreeTarget('embedded');

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.id,
        toWorkerId: worker.id,
        content: 'hello embedded while paused',
        fromSessionId: sender.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toMatchObject({ delivery: 'paused', note: PAUSED_NOTE });
      expect(deferredRepository.rows).toHaveLength(1);
      expect(deferredRepository.rows[0]).toMatchObject({
        workerId: worker.id,
        kind: 'internal-message',
        replyToSessionId: sender.id,
      });
      expect(fakeEmbeddedSpawn.captured.length).toBe(0);
    });

    it('a session that does not exist at all is still reported as not found, with nothing stored', async () => {
      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: 'no-such-session',
        content: 'hello',
        fromSessionId: 'test-sender',
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe('Session no-such-session not found');
      expect(deferredRepository.rows).toHaveLength(0);
    });

    it('on resume the PTY target receives ONE digest whose message entry carries the reply hint', async () => {
      const { target, sender, worker } = await pausedWorktreeTarget('agent');
      await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.id,
        toWorkerId: worker.id,
        content: 'please look at this',
        fromSessionId: sender.id,
      }, nextId++);

      await sessionManager.resumeSession(target.id);
      for (let i = 0; i < 400 && deferredRepository.rows.length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const written = ptyFactory.instances.flatMap((p) => p.writtenData).join('');
      expect(deferredRepository.rows).toHaveLength(0);
      expect(written.match(/\[internal:paused-digest\]/g)).toHaveLength(1);
      expect(written).toContain('count=1');
      expect(written).toContain(`reply: send_session_message toSessionId=${sender.id}`);
    });
  });

  describe('send_session_message: what the sender is told (delivery)', () => {
    // No pending Enter or outbox timer may reach the next test.
    afterEach(() => sessionManager.disposeNotificationOutbox());

    async function rebuildSessionManager(overrides: Parameters<typeof createSessionManager>[0]) {
      sessionManager = await createSessionManager(overrides);
      await remountMcpApp();
    }

    async function createTarget(options: { embedded?: true } = {}) {
      const ptyIndex = ptyFactory.instances.length;
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = options.embedded
        ? (await sessionManager.createWorker(session.id, {
            type: 'embedded-agent',
            embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
          }))!
        : session.workers.find((w) => w.type === 'agent')!;
      const sender = await sessionManager.createSession({ type: 'quick', locationPath: '/test/sender-path', agentId: 'claude-code' });
      return { session, worker, sender, pty: ptyFactory.instances[ptyIndex] };
    }

    function send(target: Awaited<ReturnType<typeof createTarget>>) {
      return callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.session.id,
        toWorkerId: target.worker.id,
        content: 'hello',
        fromSessionId: target.sender.id,
      }, nextId++);
    }

    const answer = (delivery: 'delivered' | 'queued', note?: string) =>
      ({ messageId: expect.any(String), path: expect.any(String), delivery, ...(note ? { note } : {}) }) as never;

    const notStored = (reason: string) =>
      `The message was not delivered and is not stored for later (${reason}). ` +
      'The target was not told about it; sending it again is safe.';

    const typedInto = (pty: { writtenData: string[] }) => pty.writtenData.join('').split('[internal:message]').length - 1;

    it('a quiet terminal agent: delivered, with the text typed', async () => {
      const target = await createTarget();

      const response = await send(target);

      expect(response.result?.isError).toBeUndefined();
      expect(parseToolResult(response)).toEqual(answer('delivered'));
      expect(typedInto(target.pty)).toBe(1);
    });

    it('a second message while the first waits for its Enter: queued, not typed', async () => {
      // The terminal prints nothing, so the first Enter cannot arrive during the test.
      await rebuildSessionManager({ notificationEnter: { noEchoMs: 60_000 } });
      const target = await createTarget();
      await send(target);
      expect(target.pty.writtenData).not.toContain('\r');

      const response = await send(target);

      expect(parseToolResult(response)).toEqual(answer('queued', QUEUED_NOTE));
      expect(typedInto(target.pty)).toBe(1);
      expect(target.pty.writtenData).not.toContain('\r');
      // Ends the pending wait.
      target.pty.simulateExit(0);
    });

    it('a busy terminal agent: queued, nothing typed', async () => {
      const target = await createTarget();
      target.pty.simulateData('working on it');

      const response = await send(target);

      expect(parseToolResult(response)).toEqual(answer('queued', QUEUED_NOTE));
      expect(typedInto(target.pty)).toBe(0);
    });

    it('a terminal agent showing a question: queued, nothing typed', async () => {
      const target = await createTarget();
      target.pty.simulateData('\n❯ 1. Yes\n');
      await waitFor(() => sessionManager.getWorkerActivityState(target.session.id, target.worker.id) === 'asking', 3000);

      const response = await send(target);

      expect(parseToolResult(response)).toEqual(answer('queued', QUEUED_NOTE));
      expect(typedInto(target.pty)).toBe(0);
    });

    it('a terminal agent with no terminal: queued', async () => {
      const target = await createTarget();
      target.pty.simulateExit(0);
      await waitFor(() => (sessionManager.getWorker(target.session.id, target.worker.id) as { pty: unknown }).pty === null);

      const response = await send(target);

      expect(parseToolResult(response)).toEqual(answer('queued', QUEUED_NOTE));
    });

    // The seam's own answer for a held worker is covered in session-manager-conversion-hold.test.ts.
    it('a held worker: queued', async () => {
      const target = await createTarget();
      spyOn(sessionManager, 'deliverWorkerNotification').mockResolvedValue({ ok: true, deferred: 'held' });

      const response = await send(target);

      expect(parseToolResult(response)).toEqual(answer('queued', QUEUED_NOTE));
    });

    it('a session whose pause is in flight: paused', async () => {
      await registerTestRepo();
      vol.mkdirSync('/test/pausing-target', { recursive: true });
      const ptyIndex = ptyFactory.instances.length;
      const session = await sessionManager.createSession(
        { type: 'worktree', locationPath: '/test/pausing-target', repositoryId: 'repo-1', worktreeId: 'pausing', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const sender = await sessionManager.createSession({ type: 'quick', locationPath: '/test/sender-path', agentId: 'claude-code' });
      const pty = ptyFactory.instances[ptyIndex];
      // The pause stays in flight until this terminal reports its exit.
      pty.kill = () => {};
      const pause = sessionManager.pauseSession(session.id, 'user');
      expect(sessionManager.isPausing(session.id)).toBe(true);

      const response = await send({ session, sender, pty, worker: session.workers.find((w) => w.type === 'agent')! });

      expect(parseToolResult(response)).toMatchObject({ delivery: 'paused', note: PAUSED_NOTE });
      expect(sessionManager.isPausing(session.id)).toBe(true);
      pty.simulateExit(0);
      await pause;
    });

    it.each(['terminal', 'embedded'] as const)('a %s target whose notice cannot be stored: an error', async (kind) => {
      const target = await createTarget(kind === 'embedded' ? { embedded: true } : {});
      spyOn(deferredRepository, 'insert').mockRejectedValue(new Error('disk full at /data/secret'));

      const response = await send(target);

      expect(response.result?.isError).toBe(true);
      expect(parseToolResult(response)).toEqual({ error: notStored('deferral-failed') });
    });

    it('a terminal agent with no terminal and no outbox: an error, nothing stored', async () => {
      // Without a notification store there is no outbox: nothing records the notice.
      await rebuildSessionManager({ deferredNotificationRepository: undefined });
      const target = await createTarget();
      target.pty.simulateExit(0);
      await waitFor(() => (sessionManager.getWorker(target.session.id, target.worker.id) as { pty: unknown }).pty === null);

      const response = await send(target);

      expect(response.result?.isError).toBe(true);
      expect(parseToolResult(response)).toEqual({ error: notStored('pty-inactive') });
      expect(deferredRepository.rows).toHaveLength(0);
    });
  });

  // ===========================================================================
  // delegate_to_worktree
  // ===========================================================================

  describe('delegate_to_worktree', () => {
    /**
     * Helper to initialize a RepositoryManager with optional pre-seeded repositories.
     * Repositories must have their paths present in memfs to be loaded.
     * Updates the outer `repositoryManager` and re-mounts the MCP app.
     */
    async function setupDelegateRepoManager(repos: Array<{
      id: string;
      name: string;
      path: string;
      defaultAgentId?: string | null;
    }> = []): Promise<void> {
      const db = getDatabase();
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      for (const repo of repos) {
        await sqliteRepoRepo.save({
          ...repo,
          createdAt: new Date().toISOString(),
          orchestratorSessionIds: [],
          clonedSourceRepoPath: null,
        });
      }
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });
      await remountMcpApp();
    }

    /**
     * Standard setup for delegate_to_worktree tests that need a working repository.
     * Sets up memfs with repo and config dirs, git mocks, and RepositoryManager.
     *
     * @param worktreeBranch - Branch name that the created worktree will report
     * @param options.defaultAgentId - Optional default agent ID for the repository
     * @returns The worktree path that createWorktree will produce
     */
    async function setupDelegateEnvironment(
      worktreeBranch: string = 'feat/test-branch',
      options?: { defaultAgentId?: string | null },
    ): Promise<string> {
      // The orgRepo extracted from the mock remote URL (git@github.com:owner/repo.git)
      const orgRepo = 'owner/repo';
      // The worktree path follows the pattern: AGENT_CONSOLE_HOME/repositories/<orgRepo>/worktrees/wt-001-xxxx
      // but we need to match what worktreeService actually produces.
      // We use a known pattern for the index store directory.
      const repoWorktreeDir = `${TEST_CONFIG_DIR}/repositories/${orgRepo}/worktrees`;

      // Setup memfs with config dir and repo path
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      // Configure git mocks for worktree operations.
      // The `git worktree add` invocation itself is captured by the
      // `runAsUserImpl` stub injected on the WorktreeService at the
      // top-level `beforeEach`; the captured path then feeds `listWorktrees`
      // below so the orchestration sees the newly-created worktree.
      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
      mockGit.getDefaultBranch.mockImplementation(async () => 'main');

      mockGit.listWorktrees.mockImplementation(async () => {
        const captured = mcpRunAsUserCapture.capturedWorktreePath;
        if (captured) {
          return `worktree ${TEST_REPO_PATH}\nHEAD abc123\nbranch refs/heads/main\n\nworktree ${captured}\nHEAD def456\nbranch refs/heads/${worktreeBranch}\n`;
        }
        return `worktree ${TEST_REPO_PATH}\nHEAD abc123\nbranch refs/heads/main\n`;
      });

      // Setup RepositoryManager with the test repository
      await setupDelegateRepoManager([{
        id: 'test-repo',
        name: 'test',
        path: TEST_REPO_PATH,
        defaultAgentId: options?.defaultAgentId,
      }]);

      return repoWorktreeDir;
    }

    /**
     * Find a PTY spawn call whose command arguments contain the given substring.
     * Returns undefined if no matching call is found.
     */
    function findSpawnCallByCommand(commandSubstring: string): unknown[] | undefined {
      const calls = ptyFactory.spawn.mock.calls;
      const spawnMatch = calls.find((call) => {
        const cmd = call[1]?.join(' ') ?? '';
        return cmd.includes(commandSubstring);
      });
      if (spawnMatch) return spawnMatch;
      const ptyMatch = ptyFactory.instances.find((pty) =>
        pty.writtenData.some((d) => d.includes(commandSubstring)),
      );
      if (ptyMatch) {
        const idx = ptyFactory.instances.indexOf(ptyMatch);
        return calls[idx];
      }
      return undefined;
    }

    it('should return error when repository not found', async () => {
      // Initialize RepositoryManager with no repositories
      await setupDelegateRepoManager();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'non-existent-repo',
        prompt: 'Implement feature X',
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Repository not found');
    });

    it('should return error when agent not found', async () => {
      // The repository path must exist in memfs for RepositoryManager.initialize() to load it
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        '/test/repo/.git/HEAD': 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      await setupDelegateRepoManager([{
        id: 'test-repo',
        name: 'test',
        path: '/test/repo',
      }]);

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Do something',
        agentId: 'non-existent-agent',
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Agent not found');
    });

    it('should successfully create worktree, session, and start agent worker', async () => {
      await setupDelegateEnvironment('feat/my-feature');


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Implement feature X',
        branch: 'feat/my-feature',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as {
        sessionId: string;
        workerId: string;
        worktreePath: string;
        branch: string;
      };

      // Verify result contains all expected fields
      expect(data.sessionId).toBeDefined();
      expect(data.sessionId.length).toBeGreaterThan(0);
      expect(data.workerId).toBeDefined();
      expect(data.workerId.length).toBeGreaterThan(0);
      expect(data.worktreePath).toBeDefined();
      expect(data.worktreePath.length).toBeGreaterThan(0);
      expect(data.branch).toBe('feat/my-feature');

      // Verify the session exists via list_sessions
      const listResponse = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const listData = parseToolResult(listResponse) as {
        sessions: Array<{
          id: string;
          type: string;
          worktreeId?: string;
          workers: Array<{ id: string; type: string }>;
        }>;
      };

      expect(listData.sessions.length).toBeGreaterThanOrEqual(1);
      const delegatedSession = listData.sessions.find((s) => s.id === data.sessionId);
      expect(delegatedSession).toBeDefined();
      expect(delegatedSession!.type).toBe('worktree');
      expect(delegatedSession!.worktreeId).toBe('feat/my-feature');

      // Verify the session has an agent worker
      const agentWorker = delegatedSession!.workers.find((w) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      expect(agentWorker!.id).toBe(data.workerId);
    });

    it('should auto-generate branch name from prompt when branch param is omitted', async () => {
      mockSuggestSessionMetadata.mockImplementation(async () => ({
        branch: 'feat/auto-generated-branch',
        title: 'Auto-Generated Title',
      }));

      await setupDelegateEnvironment('feat/auto-generated-branch');


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Implement automatic branch generation',
        // branch is intentionally omitted
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as {
        branch: string;
      };

      // The branch should come from suggestSessionMetadata
      expect(data.branch).toBe('feat/auto-generated-branch');

      // Verify suggestSessionMetadata was called
      expect(mockSuggestSessionMetadata).toHaveBeenCalled();
    });

    it('should use explicit branch name when provided', async () => {
      await setupDelegateEnvironment('my-explicit-branch');


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Do some work',
        branch: 'my-explicit-branch',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { branch: string };
      expect(data.branch).toBe('my-explicit-branch');

      // suggestSessionMetadata should NOT have been called when branch is explicitly provided
      expect(mockSuggestSessionMetadata).not.toHaveBeenCalled();
    });

    it('should pass custom title through to the created session', async () => {
      await setupDelegateEnvironment('feat/titled-task');


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Add dark mode support',
        branch: 'feat/titled-task',
        title: 'Dark Mode Feature',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { sessionId: string };

      // Verify the session has the custom title
      const statusResponse = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: data.sessionId,
      }, nextId++);
      const statusData = parseToolResult(statusResponse) as { title?: string };

      expect(statusData.title).toBe('Dark Mode Feature');
    });

    it('should call fetchRemote by default when useRemote is omitted', async () => {
      await setupDelegateEnvironment('feat/remote-branch');

      // fetchRemote is already mocked by mock-git-helper (resolves successfully)

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Work on remote-based feature',
        branch: 'feat/remote-branch',
        // useRemote is intentionally omitted — should default to true
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      // Verify fetchRemote was called (the baseBranch defaults to 'main').
      // The 3rd arg is `requestUsername` — null here because the parent
      // session created by createValidDelegateParent() has a createdBy
      // that does not resolve in userRepository (Issue #912 / #1293).
      expect(mockGit.fetchRemote).toHaveBeenCalledWith('main', TEST_REPO_PATH, null);
    });

    it('should skip fetchRemote when useRemote is explicitly false', async () => {
      await setupDelegateEnvironment('feat/local-branch');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Work on local-only feature',
        branch: 'feat/local-branch',
        useRemote: false,
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      // Verify fetchRemote was NOT called
      expect(mockGit.fetchRemote).not.toHaveBeenCalled();
    });

    it('should return error when worktree creation fails', async () => {
      // Setup environment but make `git worktree add` fail. The runAsUser
      // stub returns a non-zero exit (with the same stderr the real git
      // would emit), which the WorktreeService surfaces via GitError.
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
      mockGit.getDefaultBranch.mockImplementation(async () => 'main');

      mcpRunAsUserCapture.responseOverride = {
        stdout: '',
        stderr: 'fatal: branch already exists',
        exitCode: 128,
        timedOut: false, cwdFailed: false,
      };

      await setupDelegateRepoManager([{
        id: 'test-repo',
        name: 'test',
        path: TEST_REPO_PATH,
      }]);

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Try to create duplicate worktree',
        branch: 'existing-branch',
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Worktree creation failed');
    });

    it('should find worktree via DB even when git does not report it (orphaned)', async () => {
      // Setup environment with worktree creation succeeding but git listWorktrees
      // not returning it. With DB-based tracking, the worktree is still found as
      // an orphaned entry because createWorktree saves a record to the DB.
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
      mockGit.getDefaultBranch.mockImplementation(async () => 'main');

      mockGit.listWorktrees.mockImplementation(async () => {
        // Only return the main worktree; the created worktree is NOT in git output
        return `worktree ${TEST_REPO_PATH}\nHEAD abc123\nbranch refs/heads/main\n`;
      });

      await setupDelegateRepoManager([{
        id: 'test-repo',
        name: 'test',
        path: TEST_REPO_PATH,
      }]);

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test orphaned worktree lookup via DB',
        branch: 'feat/ghost-worktree',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as {
        sessionId: string;
        worktreePath: string;
      };
      expect(data.sessionId).toBeDefined();
      expect(data.worktreePath).toBeDefined();
    });

    it('should rollback worktree when session is deleted before delegation completes', async () => {
      await setupDelegateEnvironment('feat/deleted-session');

      // Create the valid parent session BEFORE installing the createSession
      // override below -- otherwise the override would also delete the
      // parent session created by createValidDelegateParent(), and the
      // delegate call would fail at the S3(a) parent-lookup check instead
      // of reaching the race condition this test actually exercises.
      const parent = await createValidDelegateParent();

      // Intercept createSession: after it creates the session, immediately delete it
      // to simulate a concurrent deletion race condition
      const originalCreateSession = sessionManager.createSession.bind(sessionManager);
      sessionManager.createSession = async (...args: Parameters<typeof sessionManager.createSession>) => {
        const session = await originalCreateSession(...args);
        // Delete the session immediately to simulate race condition
        await sessionManager.deleteSession(session.id);
        return session;
      };

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test session deleted during delegation',
        branch: 'feat/deleted-session',
        ...parent,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Session was deleted before delegation could complete');

      // Verify removeWorktree was called for rollback
      expect(mockGit.removeWorktree).toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // Agent selection priority: agentId > repo.defaultAgentId > CLAUDE_CODE
    // -----------------------------------------------------------------------

    it('should use repository defaultAgentId when agentId is not provided', async () => {
      const registered = await agentManager.registerAgent({
        name: 'Repo Default Agent',
        commandTemplate: 'repo-default-agent {{prompt}}',
      });

      await setupDelegateEnvironment('feat/repo-default', {
        defaultAgentId: registered.id,
      });


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test repo default agent selection',
        branch: 'feat/repo-default',
        // agentId is intentionally omitted
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(findSpawnCallByCommand('repo-default-agent')).toBeDefined();
    });

    it('should fall back to claude-code-builtin when agentId is not provided and repository has no defaultAgentId', async () => {
      await setupDelegateEnvironment('feat/no-default');


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test fallback to claude-code-builtin',
        branch: 'feat/no-default',
        // agentId is intentionally omitted
        ...(await createValidDelegateParent()),
      }, nextId++);

      // Success proves claude-code-builtin was used (the only registered agent)
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string };
      expect(data.sessionId).toBeDefined();
    });

    it('should use explicit agentId even when repository has defaultAgentId', async () => {
      const repoDefault = await agentManager.registerAgent({
        name: 'Repo Default Agent',
        commandTemplate: 'repo-default-agent {{prompt}}',
      });
      const explicitAgent = await agentManager.registerAgent({
        name: 'Explicit Agent',
        commandTemplate: 'explicit-agent {{prompt}}',
      });

      await setupDelegateEnvironment('feat/explicit-override', {
        defaultAgentId: repoDefault.id,
      });


      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test explicit agentId overrides repo default',
        branch: 'feat/explicit-override',
        agentId: explicitAgent.id,
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(findSpawnCallByCommand('explicit-agent')).toBeDefined();
      expect(findSpawnCallByCommand('repo-default-agent')).toBeUndefined();
    });

    // -----------------------------------------------------------------------
    // model / reasoningEffort parameters (Issue #1541)
    // -----------------------------------------------------------------------

    it('accepts model/reasoningEffort for a capable agent and forwards them into the spawned PTY command', async () => {
      const capableAgent = await agentManager.registerAgent({
        name: 'Capable Agent',
        commandTemplate: 'capable-agent {{model:+--model}}{{effort:+--effort}}{{prompt}}',
      });

      await setupDelegateEnvironment('feat/model-effort-ok', {
        defaultAgentId: capableAgent.id,
      });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test model/reasoningEffort forwarding',
        branch: 'feat/model-effort-ok',
        agentId: capableAgent.id,
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(findSpawnCallByCommand("--model 'claude-opus-4-6'")).toBeDefined();
      expect(findSpawnCallByCommand("--effort 'high'")).toBeDefined();
    });

    it('rejects model for an agent whose template has no {{model...}} placeholder', async () => {
      const incapableAgent = await agentManager.registerAgent({
        name: 'Incapable Agent',
        commandTemplate: 'incapable-agent {{prompt}}',
      });

      await setupDelegateEnvironment('feat/model-rejected', {
        defaultAgentId: incapableAgent.id,
      });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test model rejection',
        branch: 'feat/model-rejected',
        agentId: incapableAgent.id,
        model: 'claude-opus-4-6',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('model');
    });

    it('rejects reasoningEffort for an agent whose template has no {{effort...}} placeholder', async () => {
      const incapableAgent = await agentManager.registerAgent({
        name: 'Incapable Agent 2',
        commandTemplate: 'incapable-agent-2 {{prompt}}',
      });

      await setupDelegateEnvironment('feat/effort-rejected', {
        defaultAgentId: incapableAgent.id,
      });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test reasoningEffort rejection',
        branch: 'feat/effort-rejected',
        agentId: incapableAgent.id,
        reasoningEffort: 'high',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('reasoningEffort');
    });

    it('should return error when repository defaultAgentId references a deleted agent', async () => {
      // Register an agent, then set it as the repository default
      const tempAgent = await agentManager.registerAgent({
        name: 'Soon Deleted Agent',
        commandTemplate: 'soon-deleted {{prompt}}',
      });

      await setupDelegateEnvironment('feat/deleted-default', {
        defaultAgentId: tempAgent.id,
      });

      // Delete the agent. The DB cascades ON DELETE SET NULL for default_agent_id,
      // but RepositoryManager's in-memory cache still holds the stale defaultAgentId.
      await agentManager.unregisterAgent(tempAgent.id);

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test deleted default agent',
        branch: 'feat/deleted-default',
        // agentId is intentionally omitted so the stale defaultAgentId is used
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Agent not found');
    });

    // -----------------------------------------------------------------------
    // Agent name resolution (agentName parameter)
    // -----------------------------------------------------------------------

    it('should resolve agentName to agentId', async () => {
      await agentManager.registerAgent({
        name: 'My Custom Agent',
        commandTemplate: 'my-custom-agent {{prompt}}',
      });

      await setupDelegateEnvironment('feat/agent-name-test');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test agentName resolution',
        branch: 'feat/agent-name-test',
        agentName: 'My Custom Agent',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(findSpawnCallByCommand('my-custom-agent')).toBeDefined();
    });

    it('should return error when agentName matches no agent', async () => {
      await setupDelegateEnvironment('feat/no-match');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test non-existent agentName',
        branch: 'feat/no-match',
        agentName: 'Non-Existent Agent',
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('No agent found with name: Non-Existent Agent');
    });

    it('should return error when agentName matches multiple agents', async () => {
      await agentManager.registerAgent({
        name: 'Ambiguous Agent',
        commandTemplate: 'ambiguous-1 {{prompt}}',
      });
      await agentManager.registerAgent({
        name: 'Ambiguous Agent',
        commandTemplate: 'ambiguous-2 {{prompt}}',
      });

      await setupDelegateEnvironment('feat/ambiguous');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test ambiguous agentName',
        branch: 'feat/ambiguous',
        agentName: 'Ambiguous Agent',
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Multiple agents match name "Ambiguous Agent"');
      expect(data.error).toContain('Use agentId to specify');
    });

    it('should use agentId when both agentId and agentName are provided', async () => {
      const agentById = await agentManager.registerAgent({
        name: 'Agent By Id',
        commandTemplate: 'agent-by-id {{prompt}}',
      });
      await agentManager.registerAgent({
        name: 'Agent By Name',
        commandTemplate: 'agent-by-name {{prompt}}',
      });

      await setupDelegateEnvironment('feat/both-params');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test agentId takes precedence over agentName',
        branch: 'feat/both-params',
        agentId: agentById.id,
        agentName: 'Agent By Name',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(findSpawnCallByCommand('agent-by-id')).toBeDefined();
      expect(findSpawnCallByCommand('agent-by-name')).toBeUndefined();
    });

    // -----------------------------------------------------------------------
    // EmbeddedAgent selection (Issue #1161): agentId/agentName resolves
    // against EmbeddedAgentManager as a fallback when there is no
    // AgentManager (terminal) match. Short-term facade fix; the structural
    // unification of both registries is tracked by Issue #1160.
    // -----------------------------------------------------------------------

    it('should create an embedded-agent initial worker when agentId matches an embedded agent', async () => {
      await setupDelegateEnvironment('feat/embedded-by-id');

      // Issue #1260 PR-1: `delegate_to_worktree` now eagerly activates an
      // embedded-agent initial worker, which requires the created session to
      // have a `createdBy` (to mint the worker's MCP caller identity). A
      // parent session provides that via the standard delegate inheritance
      // path (see "should inherit createdBy from parent session" above).
      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: 'parent-user-embedded-by-id' });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test embedded agent selection by id',
        branch: 'feat/embedded-by-id',
        agentId: TEST_EMBEDDED_AGENT_DEF.id,
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
        skipMessageCallbackPrompt: true,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string; workerId: string };

      const session = sessionManager.getSession(data.sessionId);
      expect(session).toBeDefined();
      const worker = session!.workers.find((w) => w.id === data.workerId);
      expect(worker).toBeDefined();
      expect(worker!.type).toBe('embedded-agent');
      if (worker!.type === 'embedded-agent') {
        expect(worker!.embeddedAgentId).toBe(TEST_EMBEDDED_AGENT_DEF.id);
        // Auto-activated by the delegate path itself (Issue #1260 Gap 1).
        expect(worker!.activated).toBe(true);
      }
      expect(fakeEmbeddedSpawn.captured.length).toBe(1);
    });

    it('should create an embedded-agent initial worker when agentName matches an embedded agent', async () => {
      await setupDelegateEnvironment('feat/embedded-by-name');

      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: 'parent-user-embedded-by-name' });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test embedded agent selection by name',
        branch: 'feat/embedded-by-name',
        agentName: TEST_EMBEDDED_AGENT_DEF.name,
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
        skipMessageCallbackPrompt: true,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string; workerId: string };

      const session = sessionManager.getSession(data.sessionId);
      expect(session).toBeDefined();
      const worker = session!.workers.find((w) => w.id === data.workerId);
      expect(worker).toBeDefined();
      expect(worker!.type).toBe('embedded-agent');
      if (worker!.type === 'embedded-agent') {
        expect(worker!.embeddedAgentId).toBe(TEST_EMBEDDED_AGENT_DEF.id);
        expect(worker!.activated).toBe(true);
      }
      expect(fakeEmbeddedSpawn.captured.length).toBe(1);
    });

    // -----------------------------------------------------------------------
    // embedded-agent model / reasoningEffort / contextWindowTokens parameters
    // (Issue #1554)
    // -----------------------------------------------------------------------

    it('accepts model/reasoningEffort/contextWindowTokens for an embedded agent and forwards them to the persisted worker', async () => {
      await setupDelegateEnvironment('feat/embedded-model-params');

      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: 'parent-user-embedded-model-params' });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test embedded-agent model/reasoningEffort/contextWindowTokens forwarding',
        branch: 'feat/embedded-model-params',
        agentId: TEST_EMBEDDED_AGENT_DEF.id,
        model: 'qwen3:14b',
        reasoningEffort: 'high',
        contextWindowTokens: 32000,
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
        skipMessageCallbackPrompt: true,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string; workerId: string };

      // model/reasoningEffort/contextWindowTokens are not part of the public
      // Worker/EmbeddedAgentWorker wire shape -- verify the persisted
      // representation instead (mirrors session-manager.test.ts's pattern).
      const persisted = await sessionManager.getSessionRepository().findById(data.sessionId);
      const persistedWorker = persisted!.workers.find((w: PersistedWorker) => w.id === data.workerId);
      expect(persistedWorker).toBeDefined();
      expect(persistedWorker && persistedWorker.type === 'embedded-agent' ? persistedWorker.model : undefined).toBe('qwen3:14b');
      expect(persistedWorker && persistedWorker.type === 'embedded-agent' ? persistedWorker.reasoningEffort : undefined).toBe('high');
      expect(persistedWorker && persistedWorker.type === 'embedded-agent' ? persistedWorker.contextWindowTokens : undefined).toBe(32000);
    });

    it('rejects contextWindowTokens without an accompanying model override for an embedded agent (agent-surface.md Ruling 4)', async () => {
      await setupDelegateEnvironment('feat/embedded-cw-rejected');

      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: 'parent-user-embedded-cw-rejected' });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test contextWindowTokens rejection without model',
        branch: 'feat/embedded-cw-rejected',
        agentId: TEST_EMBEDDED_AGENT_DEF.id,
        contextWindowTokens: 32000,
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
        skipMessageCallbackPrompt: true,
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('contextWindowTokens');
    });

    it('should return error when agentName matches both a terminal agent and an embedded agent', async () => {
      const sharedName = 'Shared Cross-Registry Name';
      const terminalAgent = await agentManager.registerAgent({
        name: sharedName,
        commandTemplate: 'shared-name-terminal {{prompt}}',
      });
      const embeddedDef: EmbeddedAgentDefinition = {
        id: 'def-shared-name',
        name: sharedName,
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        isBuiltIn: false,
        createdBy: 'user-1',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      embeddedAgentDefsById.set(embeddedDef.id, embeddedDef);

      await setupDelegateEnvironment('feat/cross-registry-ambiguous');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test cross-registry ambiguous agentName',
        branch: 'feat/cross-registry-ambiguous',
        agentName: sharedName,
        ...(await createValidDelegateParent()),
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain(`Multiple agents match name "${sharedName}"`);
      expect(data.error).toContain('Use agentId to specify');
      // Sanity: both registries' matches are named in the error message.
      expect(data.error).toContain(`(${terminalAgent.id})`);
      expect(data.error).toContain(`(${embeddedDef.id})`);
    });

    // -----------------------------------------------------------------------
    // Message callback prompt (parentSessionId / parentWorkerId)
    // -----------------------------------------------------------------------

    /**
     * Extract the delivered prompt for the PTY spawn call that matches the
     * given session ID. After Issue #851, the prompt was embedded directly
     * into the spawn command via shellEscape (single-quoted literal),
     * instead of being indirected through env.__AGENT_PROMPT__. After Issue
     * #1234, the injected command no longer embeds the prompt at all --
     * `activateAgentWorkerPty` writes it to a file and injects a bounded
     * `claude "$(cat '<path>')"` command instead (avoids truncation when the
     * injected line exceeds the tty's canonical-mode input buffer). This
     * helper extracts the file path from the injected command and looks up
     * the content captured by the `fakeRunAsUserAlwaysSuccess` seam above.
     */
    function getAgentPromptForSession(sessionId: string): string {
      const calls = ptyFactory.spawn.mock.calls;
      const callIndex = calls.findIndex((call) =>
        call[2]?.env?.AGENT_CONSOLE_SESSION_ID === sessionId,
      );
      expect(callIndex).toBeGreaterThanOrEqual(0);
      const pty = ptyFactory.instances[callIndex];
      expect(pty).toBeDefined();
      const commandWithCR = pty.writtenData.find((d) => d.endsWith('\r'));
      expect(commandWithCR).toBeDefined();
      const command = commandWithCR!.slice(0, -1);
      const fileMatch = command.match(/\$\(cat '((?:[^']|'\\'')*)'\)/);
      if (fileMatch) {
        const filePath = fileMatch[1].replace(/'\\''/g, "'");
        const content = capturedPromptFileWrites.get(filePath);
        expect(content).toBeDefined();
        return content!;
      }
      // Fallback for templates that still embed the prompt inline (no
      // {{prompt}}-bearing promptFilePath write occurred).
      return extractPromptFromSpawnCommand(command);
    }

    it('gives the delegated child exactly the shared module\'s callback prompt (the one the bootstrap config\'s children get)', async () => {
      await setupDelegateEnvironment('feat/callback-shared-module');

      const parent = await createValidDelegateParent();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Shared module prompt',
        branch: 'feat/callback-shared-module',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string };
      expect(getAgentPromptForSession(data.sessionId)).toBe(
        buildMessageCallbackPrompt('Shared module prompt', parent.parentSessionId, parent.parentWorkerId),
      );
    });

    it('should append callback instructions to prompt when parent IDs are provided', async () => {
      await setupDelegateEnvironment('feat/callback-test');

      const parent = await createValidDelegateParent();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Implement callback feature',
        branch: 'feat/callback-test',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { sessionId: string };
      const agentPrompt = getAgentPromptForSession(data.sessionId);

      // Should contain both the original prompt and callback instructions
      expect(agentPrompt).toContain('Implement callback feature');
      expect(agentPrompt).toContain(`toSessionId: "${parent.parentSessionId}"`);
      expect(agentPrompt).toContain(`toWorkerId: "${parent.parentWorkerId}"`);
      expect(agentPrompt).toContain('[Message Callback Instructions]');

      // Verify structure includes separator and all required fields
      expect(agentPrompt).toContain('\n---\n');
      expect(agentPrompt).toContain('Task completion');
      expect(agentPrompt).toContain('send_session_message');
      // Issue #1696: fromSessionId is now optional for embedded agents (the
      // bearer token identifies them); only terminal agents need to source
      // AGENT_CONSOLE_SESSION_ID from their environment.
      expect(agentPrompt).toContain(
        'fromSessionId: omit it if you are an embedded agent (your bearer token identifies you); terminal agents pass AGENT_CONSOLE_SESSION_ID',
      );
      expect(agentPrompt).toContain('You have a parent session');

      // Verify PR merge notification instructions
      expect(agentPrompt).toContain('PR merged');
      expect(agentPrompt).toContain('[inbound:pr:merged]');

      // Verify consultation instructions
      expect(agentPrompt).toContain('Questions or concerns');
      expect(agentPrompt).toContain('wait for a response');

      // Verify numbered list structure
      expect(agentPrompt).toMatch(/1\.\s+\*\*Task completion\*\*/);
      expect(agentPrompt).toMatch(/2\.\s+\*\*PR merged\*\*/);
      expect(agentPrompt).toMatch(/3\.\s+\*\*Questions or concerns\*\*/);

      // Verify section order: PR merged instructions come before wait-for-response instruction
      const prMergedIndex = agentPrompt.indexOf('[inbound:pr:merged]');
      const waitForResponseIndex = agentPrompt.indexOf('wait for a response');
      expect(prMergedIndex).toBeGreaterThan(-1);
      expect(waitForResponseIndex).toBeGreaterThan(-1);
      expect(prMergedIndex).toBeLessThan(waitForResponseIndex);

      // Verify the old monolithic prompt text is replaced (not present alongside new structure)
      // The old single-paragraph text directed the agent "to the requesting session" — the new
      // three-section structure uses "report your results back." without that suffix.
      expect(agentPrompt).not.toContain('you MUST report your results back to the requesting session');
    });

    it('should NOT append callback instructions when skipMessageCallbackPrompt is true', async () => {
      await setupDelegateEnvironment('feat/skip-callback');

      const parent = await createValidDelegateParent();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Implement feature without callback',
        branch: 'feat/skip-callback',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
        skipMessageCallbackPrompt: true,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { sessionId: string };
      const agentPrompt = getAgentPromptForSession(data.sessionId);

      expect(agentPrompt).toContain('Implement feature without callback');
      expect(agentPrompt).not.toContain('[Message Callback Instructions]');
      expect(agentPrompt).not.toContain('toSessionId');
      expect(agentPrompt).not.toContain('toWorkerId');
    });

    // -----------------------------------------------------------------------
    // Issue #1293 T1: parentSessionId/parentWorkerId are now schema-required
    // (S1), and the old runtime XOR guard is deleted (S2) -- an invalid
    // combination is unrepresentable at the schema layer instead of being
    // caught by a handler-level check. These three tests replace the old
    // "returns a custom XOR error" / "silently succeeds without parent IDs"
    // tests, whose premises (reaching the handler with a partial or absent
    // pair) are no longer reachable.
    //
    // Polarity note: the two "only one id provided" cases below assert on
    // the SDK's own schema-validation wording ("Invalid arguments for tool
    // delegate_to_worktree" / naming the specific missing field). Issue
    // #1696 made parentSessionId/parentWorkerId optional again at the schema
    // layer -- they now default to the caller's own identity via
    // `resolveSelfIdentity` when a bearer token is presented -- so a
    // tokenless call with a partial or absent pair is no longer a SCHEMA
    // violation (the SDK's "Invalid arguments" wording is gone); it is
    // refused by `resolveSelfIdentity`'s case 5 instead ("requires
    // <argName> for a caller without a bearer token"), returned as the
    // tool's ordinary `{"error": "..."}` JSON payload via `errorResult`.
    //
    // Polarity note: the assertion is on the SPECIFIC wording the helper
    // produces, not just `isError: true` -- a bare `isError: true` does not
    // discriminate this refusal from any other unrelated error the handler
    // could produce for the same call.
    it('should reject the call when only parentSessionId is provided (parentWorkerId missing), tokenless -- resolveSelfIdentity case 5 (Issue #1696)', async () => {
      await setupDelegateEnvironment('feat/partial-caller');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test partial parent IDs',
        branch: 'feat/partial-caller',
        parentSessionId: 'caller-session-123',
        // parentWorkerId is intentionally omitted -- no bearer token to default from
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('requires parentWorkerId for a caller without a bearer token');
    });

    it('should reject the call when only parentWorkerId is provided (parentSessionId missing), tokenless -- resolveSelfIdentity case 5 (Issue #1696)', async () => {
      await setupDelegateEnvironment('feat/partial-worker');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test partial parent IDs',
        branch: 'feat/partial-worker',
        // parentSessionId is intentionally omitted -- no bearer token to default from
        parentWorkerId: 'caller-worker-456',
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('requires parentSessionId for a caller without a bearer token');
    });

    it('should reject the call when both parentSessionId and parentWorkerId are omitted, tokenless -- resolveSelfIdentity case 5 (Issue #1696)', async () => {
      await setupDelegateEnvironment('feat/no-caller');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Normal delegation without caller IDs',
        branch: 'feat/no-caller',
        // parentSessionId and parentWorkerId are both intentionally omitted, no bearer token
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('requires parentSessionId for a caller without a bearer token');
    });

    it('should inherit createdBy from parent session', async () => {
      await setupDelegateEnvironment('feat/inherit-created-by');


      // Create a parent session with a known createdBy
      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: 'parent-user-abc' });

      // Delegate with parentSessionId referencing the parent
      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test createdBy inheritance',
        branch: 'feat/inherit-created-by',
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { sessionId: string };

      // Verify the child session inherited createdBy from the parent
      const childSession = sessionManager.getSession(data.sessionId);
      expect(childSession).toBeDefined();
      expect(childSession!.createdBy).toBe('parent-user-abc');
    });

    it('should inherit createdBy from parent session even when the target repository is bound to a DIFFERENT shared account (Issue #1842 item 5, inheritance wins over binding)', async () => {
      await setupDelegateEnvironment('feat/inherit-created-by-over-binding');

      // Two real, registered shared accounts: A (the parent session's
      // owner) and B (bound to the repository). `repositories.shared_account_user_id`
      // has a FOREIGN KEY to `shared_accounts(user_id)`, which itself FKs to
      // `users(id)` -- both must be real rows for the binding to persist.
      const db = getDatabase();
      const sharedAccountRepo = new SqliteSharedAccountRepository(db);
      const userA = await userRepository.upsertByOsUid(9301, 'shared-account-a', '/home/shared-account-a');
      const userB = await userRepository.upsertByOsUid(9302, 'shared-account-b', '/home/shared-account-b');
      await sharedAccountRepo.register(userA.id, null);
      await sharedAccountRepo.register(userB.id, null);

      // Bind the test repository to shared account B -- directly via the
      // repository layer (no `SharedAccountRegistry` wiring needed:
      // delegate_to_worktree never reads this binding at all, which is
      // exactly the property this test pins).
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      await sqliteRepoRepo.update('test-repo', { sharedAccountUserId: userB.id });

      // Parent session's createdBy is shared account A -- a DIFFERENT
      // account than the repository's binding.
      const parentSession = await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
      }, { createdBy: userA.id });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test createdBy inheritance wins over repository binding',
        branch: 'feat/inherit-created-by-over-binding',
        parentSessionId: parentSession.id,
        parentWorkerId: firstAgentWorkerId(parentSession),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string };

      const childSession = sessionManager.getSession(data.sessionId);
      expect(childSession).toBeDefined();
      // The crux: createdBy is the PARENT's account (A), never the
      // repository's bound account (B).
      expect(childSession!.createdBy).toBe(userA.id);
      expect(childSession!.createdBy).not.toBe(userB.id);
    });

    it(
      'should inherit createdBy from the TOKEN session\'s parent when parentSessionId/parentWorkerId are both ' +
        'omitted (resolveSelfIdentity defaulting, Issue #1696) -- equality with the token session\'s createdBy, ' +
        'not merely non-null',
      async () => {
        // Polarity note: on pre-#1696 code, parentSessionId/parentWorkerId
        // were schema-required (`z.string().min(1, ...)`), so this exact
        // call -- omitting both -- is refused by the MCP SDK's own zod
        // validation ("Invalid arguments for tool delegate_to_worktree")
        // before the handler, let alone `resolveSelfIdentity`, is ever
        // reached. This test fails on that tree.
        await setupDelegateEnvironment('feat/self-identity-default');

        // The parent session whose identity the bearer token proves.
        const parent = await sessionManager.createSession(
          { type: 'quick', locationPath: TEST_REPO_PATH },
          { createdBy: 'token-parent-user-xyz' },
        );
        const parentAgentWorkerId = firstAgentWorkerId(parent);

        const registry = new McpTokenRegistry();
        const token = registry.mint({
          sessionId: parent.id,
          workerId: parentAgentWorkerId,
          userId: 'token-parent-user-xyz',
        });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

        const response = await callTool(
          app,
          mcpSessionId,
          'delegate_to_worktree',
          {
            repositoryId: 'test-repo',
            prompt: 'Test resolveSelfIdentity defaulting for the delegate pair',
            branch: 'feat/self-identity-default',
            // parentSessionId and parentWorkerId are BOTH intentionally
            // omitted -- resolveSelfIdentity must default the pair to the
            // bearer token's own (sessionId, workerId).
          },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBeUndefined();
        const data = parseToolResult(response) as { sessionId: string };

        const childSession = sessionManager.getSession(data.sessionId);
        expect(childSession).toBeDefined();
        // The inheritance path: equality with the TOKEN session's
        // createdBy specifically, not merely "is non-null".
        expect(childSession!.createdBy).toBe(parent.createdBy);
        expect(childSession!.createdBy).toBe('token-parent-user-xyz');
        expect(childSession!.parentSessionId).toBe(parent.id);
        expect(childSession!.parentWorkerId).toBe(parentAgentWorkerId);

        // The callback-prompt block was composed with the RESOLVED
        // (defaulted) pair, not an empty/omitted one.
        const agentPrompt = getAgentPromptForSession(data.sessionId);
        expect(agentPrompt).toContain(`toSessionId: "${parent.id}"`);
        expect(agentPrompt).toContain(`toWorkerId: "${parentAgentWorkerId}"`);
        expect(agentPrompt).toContain('[Message Callback Instructions]');
      },
    );

    it('errors (S3a) naming the id when parentSessionId does not resolve to any session (Issue #1293 T2)', async () => {
      await setupDelegateEnvironment('feat/stale-parent');

      const createWorktreeSpy = jest.spyOn(worktreeService, 'createWorktree');

      // Before Issue #1293, a stale/fabricated parentSessionId silently
      // degraded to a null-owned, dead-agent session -- the incident this
      // Issue closes. It must now error naming the id, with zero worktree
      // side effect (the check runs before createWorktree is reached).
      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test stale parentSessionId',
        branch: 'feat/stale-parent',
        parentSessionId: 'fabricated-parent-session-id',
        parentWorkerId: 'parent-worker-id',
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('fabricated-parent-session-id');
      expect(data.error).toContain('Parent session not found');
      expect(createWorktreeSpy).not.toHaveBeenCalled();
    });

    // -------------------------------------------------------------------------
    // Issue #1293 S3b (Architect ruling, bundled per CodeRabbit finding on
    // PR #1302): parentWorkerId must resolve against the PARENT session's
    // own workers (never a global lookup) and must name a worker capable of
    // receiving send_session_message. Validation is UNCONDITIONAL --
    // skipMessageCallbackPrompt does not exempt it, because the id is
    // stored on the child session and exported as
    // AGENT_CONSOLE_PARENT_WORKER_ID regardless of the prompt append, and
    // an unresolvable id is embedded verbatim into the delegated agent's
    // standing callback instructions (buildMessageCallbackPrompt) when the
    // prompt IS appended.
    // -------------------------------------------------------------------------
    it('errors naming the id when parentWorkerId does not resolve to any worker in the parent session (Issue #1293 T2b)', async () => {
      await setupDelegateEnvironment('feat/stale-worker');

      const parentSession = await sessionManager.createSession(
        { type: 'quick', locationPath: TEST_REPO_PATH },
        { createdBy: 'parent-user-stale-worker' },
      );
      const createWorktreeSpy = jest.spyOn(worktreeService, 'createWorktree');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test stale parentWorkerId',
        branch: 'feat/stale-worker',
        parentSessionId: parentSession.id,
        parentWorkerId: 'fabricated-worker-id-not-in-session',
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('fabricated-worker-id-not-in-session');
      expect(data.error).toContain(parentSession.id);
      expect(data.error).toContain('Parent worker not found');
      expect(createWorktreeSpy).not.toHaveBeenCalled();
    });

    it('errors naming the type when parentWorkerId names a worker that cannot receive session messages (Issue #1293 T2b)', async () => {
      await setupDelegateEnvironment('feat/wrong-worker-type');

      const parentSession = await sessionManager.createSession(
        { type: 'quick', locationPath: TEST_REPO_PATH },
        { createdBy: 'parent-user-wrong-worker-type' },
      );
      // Every quick session also gets a git-diff worker, which cannot
      // receive send_session_message (canReceiveNotifications is
      // agent/embedded-agent only).
      const gitDiffWorker = parentSession.workers.find((w) => w.type === 'git-diff');
      expect(gitDiffWorker).toBeDefined();
      const createWorktreeSpy = jest.spyOn(worktreeService, 'createWorktree');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test wrong-type parentWorkerId',
        branch: 'feat/wrong-worker-type',
        parentSessionId: parentSession.id,
        parentWorkerId: gitDiffWorker!.id,
      }, nextId++);

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain(gitDiffWorker!.id);
      expect(data.error).toContain('cannot receive session messages');
      expect(data.error).toContain('git-diff');
      expect(createWorktreeSpy).not.toHaveBeenCalled();
    });

    it('delegates successfully when parentWorkerId names a real agent worker on the parent session (Issue #1293 T3 extension)', async () => {
      await setupDelegateEnvironment('feat/valid-own-worker');

      // The self-referential case every legitimate caller exercises: a
      // worker passing its OWN session/worker ids (AGENT_CONSOLE_SESSION_ID
      // / AGENT_CONSOLE_WORKER_ID) as the delegate's parent.
      const parent = await createValidDelegateParent();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test valid own-worker delegation',
        branch: 'feat/valid-own-worker',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string };
      expect(data.sessionId).toBeDefined();
    });

    // Invariant-preservation, NOT new-mechanism: this does not flip against
    // pre-fix code (pre-fix had no parentWorkerId validation at all, so it
    // passed then and passes now too). `canReceiveNotifications` already
    // accepts `embedded-agent` by its own definition (worker.ts:47), so
    // nothing here can fail today. Its job is prospective: it is the test
    // that would fail if `canReceiveNotifications` were ever narrowed to
    // agent-only, or if the S3b guard were rewritten to hardcode
    // `type === 'agent'` instead of consuming the shared predicate --
    // either mistake would break embedded-agent delegation silently while
    // every OTHER test in this file (which all use an 'agent'-type parent
    // worker) kept passing.
    it('delegates successfully when parentWorkerId names an embedded-agent worker on the parent session (Issue #1293, canReceiveNotifications accept-side coverage)', async () => {
      await setupDelegateEnvironment('feat/embedded-parent-worker');

      const parentSession = await sessionManager.createSession(
        { type: 'quick', locationPath: TEST_REPO_PATH },
        { createdBy: 'parent-user-embedded-parent-worker' },
      );
      const embeddedParentWorker = await sessionManager.createWorker(parentSession.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      expect(embeddedParentWorker).not.toBeNull();
      expect(embeddedParentWorker!.type).toBe('embedded-agent');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test embedded-agent parent worker delegation',
        branch: 'feat/embedded-parent-worker',
        parentSessionId: parentSession.id,
        parentWorkerId: embeddedParentWorker!.id,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string };
      expect(data.sessionId).toBeDefined();
    });

    // -------------------------------------------------------------------------
    // Issue #844: OS username plumbing through delegate_to_worktree
    // -------------------------------------------------------------------------
    //
    // delegate_to_worktree must resolve the parent session's createdBy (a
    // users.id UUID) to its OS `username` via `userRepository.findById` and
    // pass that username down to `worktreeService.createWorktree` as the
    // `requestUsername` parameter. `runAsUser` then either elevates (multi-user
    // mode) or bypasses elevation (AUTH_MODE=none / null username).
    //
    // The tests below spy on `worktreeService.createWorktree` to capture the
    // exact `requestUsername` argument the MCP path passes through, covering:
    //   1. Resolved username path (parent user exists in userRepository)
    //   2. Parent exists but createdBy is null/undefined -> S3(b) error (Issue #1293)
    //   3. Parent createdBy is a UUID that does not resolve -> null
    //
    // A fourth case existed here previously ("no parentSessionId -> null");
    // it is now unreachable (parentSessionId is schema-required, Issue #1293
    // S1) and is covered instead by the "Issue #1293 T1" schema-rejection
    // tests above.
    describe('Issue #844: OS username plumbing', () => {
      /**
       * Spy on `worktreeService.createWorktree` and return the spy so tests
       * can read the captured arguments. The wrapped implementation delegates
       * to the real method so the rest of the orchestration still runs.
       */
      function spyCreateWorktree() {
        return jest.spyOn(worktreeService, 'createWorktree');
      }

      it('plumbs resolved OS username when parent createdBy resolves to a registered user', async () => {
        await setupDelegateEnvironment('feat/username-resolved');

        // Seed userRepository with an OS user; upsertByOsUid returns the
        // assigned UUID which we then thread through as the parent session's
        // createdBy. This mirrors the production wiring where authentication
        // assigns the same UUID and stores it on `sessions.created_by`.
        const aliceOsUid = 9001;
        const alice = await userRepository.upsertByOsUid(aliceOsUid, 'alice', '/home/alice');

        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: alice.id });

        const createWorktreeSpy = spyCreateWorktree();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Test username plumbing',
          branch: 'feat/username-resolved',
          parentSessionId: parentSession.id,
          parentWorkerId: firstAgentWorkerId(parentSession),
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();

        // createWorktree(repoPath, branch, repositoryId, baseBranch?, requestUsername?)
        expect(createWorktreeSpy).toHaveBeenCalledTimes(1);
        const callArgs = createWorktreeSpy.mock.calls[0];
        expect(callArgs[4]).toBe('alice');
      });

      it('errors (S3b) instead of resolving requestUsername when parent session has no createdBy (legacy)', async () => {
        await setupDelegateEnvironment('feat/legacy-parent');

        // Create a parent session WITHOUT createdBy - legacy / pre-multi-user
        // sessions saved before `sessions.created_by` was populated. Before
        // Issue #1293, this silently produced a null requestUsername and a
        // dead, ownerless delegated session (the incident this Issue
        // closes); now it must error before ever reaching createWorktree.
        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        });

        const createWorktreeSpy = spyCreateWorktree();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Delegation from a legacy parent',
          branch: 'feat/legacy-parent',
          parentSessionId: parentSession.id,
          parentWorkerId: 'parent-worker-id',
        }, nextId++);

        expect(response.result?.isError).toBe(true);
        const data = parseToolResult(response) as { error: string };
        expect(data.error).toContain(parentSession.id);
        expect(data.error).toContain('no createdBy');

        expect(createWorktreeSpy).not.toHaveBeenCalled();
      });

      it('passes null requestUsername when parent createdBy UUID does not resolve to a user', async () => {
        await setupDelegateEnvironment('feat/orphan-uuid');

        // Parent has a createdBy that does not correspond to any
        // userRepository entry. This is the orphan case — the foreign-key-
        // less DB layout permits a session whose createdBy was deleted from
        // (or never inserted into) the users table.
        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: 'orphan-uuid-not-in-users-table' });

        const createWorktreeSpy = spyCreateWorktree();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Delegation from an orphan parent',
          branch: 'feat/orphan-uuid',
          parentSessionId: parentSession.id,
          parentWorkerId: firstAgentWorkerId(parentSession),
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();

        expect(createWorktreeSpy).toHaveBeenCalledTimes(1);
        const callArgs = createWorktreeSpy.mock.calls[0];
        expect(callArgs[4]).toBeNull();
      });
    });

    // -------------------------------------------------------------------------
    // Issue #918: SSH_AUTH_SOCK fallback for delegated sessions
    // -------------------------------------------------------------------------
    //
    // When `delegate_to_worktree` resolves a parent's `createdBy` to a real
    // user with a non-empty `homeDir`, the handler must populate
    // `SessionCreationContext.sshAuthSockFallback` with the Linux 1Password
    // socket convention path `${homeDir}/.1password/agent.sock`. The value
    // then propagates through `createWorktreeWithSession` ->
    // `sessionManager.createSession` -> internal session -> PTY spawn.
    //
    // The tests below spy on `sessionManager.createSession` to capture the
    // `context` argument and assert the `sshAuthSockFallback` field.
    describe('Issue #918: sshAuthSockFallback propagation', () => {
      function spyCreateSession() {
        return jest.spyOn(sessionManager, 'createSession');
      }

      it('populates sshAuthSockFallback from parent user homeDir when createdBy resolves', async () => {
        await setupDelegateEnvironment('feat/ssh-fallback');

        const aliceOsUid = 9201;
        const alice = await userRepository.upsertByOsUid(aliceOsUid, 'alice918', '/home/alice918');

        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: alice.id });

        const spy = spyCreateSession();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Test SSH_AUTH_SOCK fallback propagation',
          branch: 'feat/ssh-fallback',
          parentSessionId: parentSession.id,
          parentWorkerId: firstAgentWorkerId(parentSession),
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();

        // The delegated session creation is the last call; the parent was
        // created BEFORE the spy was installed.
        const delegateCall = spy.mock.calls[spy.mock.calls.length - 1];
        const context = delegateCall[1];
        expect(context?.sshAuthSockFallback).toBe('/home/alice918/.1password/agent.sock');
      });

      it('errors (S3b) instead of creating a session when parent has no createdBy (legacy session)', async () => {
        await setupDelegateEnvironment('feat/ssh-legacy');

        // Legacy parent: no createdBy. Before Issue #1293 this proceeded
        // with sshAuthSockFallback left undefined; now S3(b) rejects the
        // call before createSession is ever reached.
        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        });

        const spy = spyCreateSession();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Delegation from a legacy parent',
          branch: 'feat/ssh-legacy',
          parentSessionId: parentSession.id,
          parentWorkerId: 'parent-worker-id',
        }, nextId++);

        expect(response.result?.isError).toBe(true);
        expect(spy).not.toHaveBeenCalled();
      });

      it('does NOT populate sshAuthSockFallback when parent createdBy UUID does not resolve', async () => {
        await setupDelegateEnvironment('feat/ssh-orphan');

        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: 'orphan-uuid-not-in-users-table' });

        const spy = spyCreateSession();

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Delegation from orphan parent',
          branch: 'feat/ssh-orphan',
          parentSessionId: parentSession.id,
          parentWorkerId: firstAgentWorkerId(parentSession),
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();

        expect(spy).toHaveBeenCalled();
        const lastCall = spy.mock.calls[spy.mock.calls.length - 1];
        const context = lastCall[1];
        expect(context?.sshAuthSockFallback).toBeUndefined();
      });
    });

    // -------------------------------------------------------------------------
    // Issue #876: suggestSessionMetadata receives resolved OS username
    // -------------------------------------------------------------------------
    //
    // Sibling of Issue #844: the same parent-createdBy -> OS-username
    // resolution must also be threaded into `suggestSessionMetadata` so the
    // headless `claude -p ...` invocation it performs runs as the requesting
    // user in multi-user mode (otherwise it runs as the server process user,
    // which has no per-user Claude auth, and silently falls back to
    // `task-<timestamp>` branch names). The tests below assert the argument
    // shape `suggestSessionMetadata` is called with, covering:
    //   1. Resolved username -> passed through; LLM-suggested branch is used.
    //   2. Orphan parent createdBy -> requestUser is null; suggestion failure
    //      falls back to `task-<timestamp>`.
    //
    // A third case existed here previously ("no parentSessionId -> requestUser
    // is null"); it is now unreachable (parentSessionId is schema-required,
    // Issue #1293 S1) and is covered instead by the "Issue #1293 T1"
    // schema-rejection tests in the delegate_to_worktree block above.
    describe('Issue #876: suggestSessionMetadata receives resolved OS username', () => {
      // Read the captured `requestUser` argument from the first
      // suggestion call (typed via the top-of-file mock parameter).
      function readSuggestRequestUser(): string | null {
        const calls = mockSuggestSessionMetadata.mock.calls;
        expect(calls.length).toBeGreaterThan(0);
        return calls[0][0].requestUser;
      }

      it('passes resolved OS username to suggestSessionMetadata when parent createdBy resolves to a registered user', async () => {
        // Seed userRepository with an OS user; upsertByOsUid assigns a UUID
        // that we thread through as the parent session's createdBy. Use a
        // distinct uid/username from the #844 block to avoid any cross-test
        // collisions on the in-memory database.
        const aliceOsUid = 9101;
        const alice = await userRepository.upsertByOsUid(aliceOsUid, 'alice876', '/home/alice876');

        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: alice.id });

        mockSuggestSessionMetadata.mockImplementationOnce(async () => ({
          branch: 'fix/diff-worker-elevation',
          title: 'Diff worker elevation',
        }));

        await setupDelegateEnvironment('fix/diff-worker-elevation');

        const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
          repositoryId: 'test-repo',
          prompt: 'Fix diff worker elevation',
          // branch intentionally omitted -> exercises the suggestion path
          parentSessionId: parentSession.id,
          parentWorkerId: firstAgentWorkerId(parentSession),
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();

        // The suggestion call must have received the resolved username, not null.
        expect(readSuggestRequestUser()).toBe('alice876');

        const data = parseToolResult(response) as { branch: string };
        expect(data.branch).toBe('fix/diff-worker-elevation');
      });

      it('passes null requestUser to suggestSessionMetadata when parent createdBy UUID does not resolve to a user', async () => {
        // Parent has a createdBy that does not correspond to any
        // userRepository entry (orphan UUID, mirrors the #844 orphan case).
        const parentSession = await sessionManager.createSession({
          type: 'quick',
          locationPath: TEST_REPO_PATH,
        }, { createdBy: 'orphan-uuid-not-in-users-table' });

        // Empty `branch` triggers the production fallback path
        // (`suggestion.error || !suggestion.branch`).
        mockSuggestSessionMetadata.mockImplementationOnce(async () => ({
          branch: '',
          title: '',
        }));

        // Freeze `Date.now` so the `task-<timestamp>` fallback name is
        // deterministic and the listWorktrees mock can match it.
        const originalDateNow = Date.now;
        Date.now = () => 876000;
        await setupDelegateEnvironment('task-876000');

        try {
          const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
            repositoryId: 'test-repo',
            prompt: 'Delegation from an orphan parent',
            // branch intentionally omitted -> exercises the suggestion path
            parentSessionId: parentSession.id,
            parentWorkerId: firstAgentWorkerId(parentSession),
          }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          const data = parseToolResult(response) as { branch: string };
          expect(data.branch).toBe('task-876000');
          // The suggestion call must have received null, not a forged username.
          expect(readSuggestRequestUser()).toBeNull();
        } finally {
          Date.now = originalDateNow;
        }
      });
    });

    it('should accept optional templateVars parameter and create session successfully', async () => {
      await setupDelegateEnvironment('feat/template-vars');

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test with template variables',
        branch: 'feat/template-vars',
        templateVars: { branch_hint: 'x' },
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as {
        sessionId: string;
        workerId: string;
        worktreePath: string;
        branch: string;
      };

      // Verify result contains all expected fields
      expect(data.sessionId).toBeDefined();
      expect(data.sessionId.length).toBeGreaterThan(0);
      expect(data.workerId).toBeDefined();
      expect(data.worktreePath).toBeDefined();
      expect(data.branch).toBe('feat/template-vars');

      // Verify the session exists via list_sessions
      const listResponse = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const listData = parseToolResult(listResponse) as {
        sessions: Array<{
          id: string;
          type: string;
        }>;
      };

      const delegatedSession = listData.sessions.find((s) => s.id === data.sessionId);
      expect(delegatedSession).toBeDefined();
    });

    it.each([
      ['model', 'templateVars.model is not persisted; use the named model parameter (agent-surface.md Ruling 3)'],
      [
        'reasoningEffort',
        'templateVars.reasoningEffort is not persisted; use the named reasoningEffort parameter (agent-surface.md Ruling 3)',
      ],
    ])('should reject the %s key in templateVars with a pointer to the named parameter', async (key, message) => {
      await setupDelegateEnvironment(`feat/template-vars-${key}`);

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test with rejected template variable',
        branch: `feat/template-vars-${key}`,
        templateVars: { [key]: 'x' },
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(JSON.stringify(response)).toContain(message);
      expect(response.result?.isError === true || response.error !== undefined).toBe(true);
    });

    it('should state in the templateVars description that values are not persisted', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      expect(listRes.status).toBe(200);

      const listBody = (await listRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, { description?: string }> };
          }>;
        };
      };
      const delegateTool = listBody.result?.tools?.find((t) => t.name === 'delegate_to_worktree');
      const templateVarsDescription = delegateTool?.inputSchema?.properties?.templateVars?.description;

      expect(templateVarsDescription).toContain('NOT persisted');
      expect(templateVarsDescription).toContain('reasoningEffort');
    });
  });

  // ===========================================================================
  // Parent session metadata persistence through MCP
  // ===========================================================================

  describe('parent session metadata persistence', () => {
    /**
     * Reuse the delegate environment setup from the delegate_to_worktree block.
     */
    async function setupParentMetadataEnvironment(): Promise<void> {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
      mockGit.getDefaultBranch.mockImplementation(async () => 'main');

      mockGit.listWorktrees.mockImplementation(async () => {
        return `worktree ${TEST_REPO_PATH}\nHEAD abc123\nbranch refs/heads/main\n`;
      });

      const db = getDatabase();
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      await sqliteRepoRepo.save({
        id: 'test-repo',
        name: 'test',
        path: TEST_REPO_PATH,
        createdAt: new Date().toISOString(),
        orchestratorSessionIds: [],
        clonedSourceRepoPath: null,
      });
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });
      await remountMcpApp();
    }

    it('should persist parentSessionId and parentWorkerId when delegate_to_worktree is called with them', async () => {
      await setupParentMetadataEnvironment();

      const parent = await createValidDelegateParent();

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test parent metadata persistence',
        branch: 'feat/persist-parent',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as { sessionId: string };

      // Verify via get_session_status that parentSessionId/parentWorkerId are returned
      const statusResponse = await callTool(app, mcpSessionId, 'get_session_status', {
        sessionId: data.sessionId,
      }, nextId++);
      const statusData = parseToolResult(statusResponse) as {
        parentSessionId?: string;
        parentWorkerId?: string;
      };

      expect(statusData.parentSessionId).toBe(parent.parentSessionId);
      expect(statusData.parentWorkerId).toBe(parent.parentWorkerId);
    });

    it('should return parentSessionId and parentWorkerId in list_sessions response', async () => {
      await setupParentMetadataEnvironment();

      const parent = await createValidDelegateParent();

      const delegateResponse = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test parent metadata in list_sessions',
        branch: 'feat/list-parent',
        parentSessionId: parent.parentSessionId,
        parentWorkerId: parent.parentWorkerId,
      }, nextId++);

      expect(delegateResponse.result?.isError).toBeUndefined();

      const delegateData = parseToolResult(delegateResponse) as { sessionId: string };

      // Verify via list_sessions that parentSessionId/parentWorkerId appear
      const listResponse = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const listData = parseToolResult(listResponse) as {
        sessions: Array<{
          id: string;
          parentSessionId?: string;
          parentWorkerId?: string;
        }>;
      };

      const delegatedSession = listData.sessions.find((s) => s.id === delegateData.sessionId);
      expect(delegatedSession).toBeDefined();
      expect(delegatedSession!.parentSessionId).toBe(parent.parentSessionId);
      expect(delegatedSession!.parentWorkerId).toBe(parent.parentWorkerId);
    });

    // Issue #1293: a "not provided" variant existed here previously; it is
    // now unreachable (parentSessionId/parentWorkerId are schema-required)
    // and is covered instead by the "Issue #1293 T1" schema-rejection tests
    // in the delegate_to_worktree block above.
  });

  // ===========================================================================
  // E2E env var injection via delegate_to_worktree
  // ===========================================================================

  describe('delegate_to_worktree env var injection', () => {
    /**
     * Helper to set up the delegate environment for env var tests.
     * Same pattern as the delegate_to_worktree describe block above.
     */
    async function setupDelegateEnvironmentForEnv(): Promise<void> {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      });
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      mockGit.getRemoteUrl.mockImplementation(async () => 'git@github.com:owner/repo.git');
      mockGit.getDefaultBranch.mockImplementation(async () => 'main');

      mockGit.listWorktrees.mockImplementation(async () => {
        return `worktree ${TEST_REPO_PATH}\nHEAD abc123\nbranch refs/heads/main\n`;
      });

      const db = getDatabase();
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      await sqliteRepoRepo.save({
        id: 'test-repo',
        name: 'test',
        path: TEST_REPO_PATH,
        createdAt: new Date().toISOString(),
        orchestratorSessionIds: [],
        clonedSourceRepoPath: null,
      });
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });
      await remountMcpApp();
    }

    it('should spawn agent worker PTY with AGENT_CONSOLE env vars', async () => {
      await setupDelegateEnvironmentForEnv();


      // Record how many PTY instances existed before this call
      const ptyCountBefore = ptyFactory.instances.length;

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'test-repo',
        prompt: 'Test env var injection',
        branch: 'feat/env-test',
        ...(await createValidDelegateParent()),
      }, nextId++);

      expect(response.result?.isError).toBeUndefined();

      const data = parseToolResult(response) as {
        sessionId: string;
        workerId: string;
      };

      // The delegate_to_worktree creates a session which spawns an agent worker PTY.
      // createSession also creates a git-diff worker, but that doesn't spawn a PTY.
      // So we should have at least one new PTY instance.
      expect(ptyFactory.instances.length).toBeGreaterThan(ptyCountBefore);

      // Find the PTY spawn call for the agent worker (the last one created by delegate)
      // The spawn calls include the env in the options parameter
      const calls = ptyFactory.spawn.mock.calls;

      // Find the spawn call that includes AGENT_CONSOLE_SESSION_ID matching our session
      const matchingCall = calls.find((call) =>
        call[2]?.env?.AGENT_CONSOLE_SESSION_ID === data.sessionId,
      );
      expect(matchingCall).toBeDefined();

      const env = matchingCall![2].env!;
      expect(env.AGENT_CONSOLE_REPOSITORY_ID).toBe('test-repo');
      expect(env.AGENT_CONSOLE_BASE_URL).toMatch(/^http:\/\/localhost:\d+$/);
      expect(env.AGENT_CONSOLE_SESSION_ID).toBe(data.sessionId);
      expect(env.AGENT_CONSOLE_WORKER_ID).toBe(data.workerId);
    });
  });

  // ===========================================================================
  // close_session
  // ===========================================================================

  describe('close_session', () => {
    it('should close an existing session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'close_session', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { sessionId: string; deleted: boolean };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessionId).toBe(session.id);
      expect(data.deleted).toBe(true);

      // Verify session is actually gone
      expect(sessionManager.getSession(session.id)).toBeUndefined();
    });

    describe('a session declared in the bootstrap config', () => {
      async function worktreeSession(): Promise<string> {
        await registerTestRepo();
        vol.mkdirSync('/test/managed-wt', { recursive: true });
        const session = await sessionManager.createSession(
          { type: 'worktree', locationPath: '/test/managed-wt', repositoryId: 'repo-1', worktreeId: 'managed', agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        return session.id;
      }

      for (const state of ['live', 'paused'] as const) {
        it(`is refused when ${state}, with nothing killed, written or queued`, async () => {
          const sessionId = await worktreeSession();
          if (state === 'paused') await sessionManager.pauseSession(sessionId, 'user');
          await remountMcpApp({ isManagedSession: (id) => id === sessionId });
          const rowBefore = await sessionRepositoryForManager.findById(sessionId);
          const jobsBefore = await testJobQueue.countJobs();
          const killedBefore = ptyFactory.instances.map((pty) => pty.killed);
          const deleteSpy = jest.spyOn(sessionManager, 'deleteSession');
          const forceDeleteSpy = jest.spyOn(sessionManager, 'forceDeleteSession');
          try {
            const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++);

            expect(response.result?.isError).toBe(true);
            expect((parseToolResult(response) as { error: string }).error).toBe(MANAGED_REFUSAL);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(forceDeleteSpy).not.toHaveBeenCalled();
            expect(await sessionRepositoryForManager.findById(sessionId)).toEqual(rowBefore);
            expect(await testJobQueue.countJobs()).toBe(jobsBefore);
            expect(ptyFactory.instances.map((pty) => pty.killed)).toEqual(killedBefore);
          } finally {
            deleteSpy.mockRestore();
            forceDeleteSpy.mockRestore();
          }
        });
      }

      it('is refused to the session itself', async () => {
        const sessionId = await worktreeSession();
        const registry = new McpTokenRegistry();
        const token = registry.mint({ sessionId, workerId: 'own-worker', userId: 'test-user-id' });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry, isManagedSession: (id) => id === sessionId });

        const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++, {
          Authorization: `Bearer ${token}`,
        });

        expect((parseToolResult(response) as { error: string }).error).toBe(MANAGED_REFUSAL);
        expect(sessionManager.getSession(sessionId)).toBeDefined();
      });

      it('leaves an unauthorized caller with the authorization error', async () => {
        const sessionId = await worktreeSession();
        const registry = new McpTokenRegistry();
        const token = registry.mint({ sessionId: 'caller-session', workerId: 'caller-worker', userId: 'another-user' });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry, isManagedSession: () => true });

        const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++, {
          Authorization: `Bearer ${token}`,
        });

        expect((parseToolResult(response) as { error: string }).error).toContain('MCP caller identity mismatch');
      });

      it('does not keep a session made by hand from being closed', async () => {
        const sessionId = await worktreeSession();
        await remountMcpApp({ isManagedSession: (id) => id === 'another-session' });

        const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(sessionManager.getSession(sessionId)).toBeUndefined();
      });
    });

    it('should return error for non-existent session', async () => {
      const response = await callTool(app, mcpSessionId, 'close_session', {
        sessionId: 'non-existent',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Session not found');
    });

    // -----------------------------------------------------------------------
    // Issue #2316: close_session reaches a paused session too, without
    // resuming it (`checkCallerOwnsSession` + `forceDeleteSession`, never
    // `resumeSession`).
    // -----------------------------------------------------------------------
    describe('paused session (Issue #2316)', () => {
      async function pausedWorktreeSession(): Promise<{ sessionId: string }> {
        await registerTestRepo();
        vol.mkdirSync('/test/paused-close-wt', { recursive: true });
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: '/test/paused-close-wt',
            repositoryId: 'repo-1',
            worktreeId: 'paused-close',
            agentId: 'claude-code',
          },
          { createdBy: 'test-user-id' },
        );
        await sessionManager.pauseSession(session.id, 'user');
        return { sessionId: session.id };
      }

      it('deletes the paused row without resuming it, and keeps the worktree directory', async () => {
        const { sessionId } = await pausedWorktreeSession();
        // Positive control: the row is actually paused before the call.
        expect((await sessionManager.resolvePausedMessageTarget(sessionId))?.session.pausedAt).toBeDefined();

        const resumeSpy = jest.spyOn(sessionManager, 'resumeSession');
        try {
          const response = await callTool(app, mcpSessionId, 'close_session', {
            sessionId,
          }, nextId++);
          const data = parseToolResult(response) as { sessionId: string; deleted: boolean };

          expect(response.result?.isError).toBeUndefined();
          expect(data.deleted).toBe(true);
          expect(resumeSpy).not.toHaveBeenCalled();
          expect(await sessionManager.resolvePausedMessageTarget(sessionId)).toBeNull();
          expect(vol.existsSync('/test/paused-close-wt')).toBe(true);
        } finally {
          resumeSpy.mockRestore();
        }
      });

      it('is refused when the caller does not own the paused session (enforce)', async () => {
        const { sessionId } = await pausedWorktreeSession();

        const registry = new McpTokenRegistry();
        const other = await userRepository.upsertByOsUid(9401, 'mallory', '/home/mallory');
        const token = registry.mint({
          sessionId: 'caller-session',
          workerId: 'caller-worker',
          userId: other.id,
        });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

        const resumeSpy = jest.spyOn(sessionManager, 'resumeSession');
        try {
          const response = await callTool(
            app,
            mcpSessionId,
            'close_session',
            { sessionId },
            nextId++,
            { Authorization: `Bearer ${token}` },
          );
          const data = parseToolResult(response) as { error: string };

          expect(response.result?.isError).toBe(true);
          expect(data.error).toContain('MCP caller identity mismatch');
          expect(resumeSpy).not.toHaveBeenCalled();
          expect((await sessionManager.resolvePausedMessageTarget(sessionId))?.session.pausedAt).toBeDefined();
        } finally {
          resumeSpy.mockRestore();
        }
      });

      it('deletes a paused main-worktree session too (close_session has no main-worktree guard)', async () => {
        await registerTestRepo();
        const mainSession = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: '/test/repo',
            repositoryId: 'repo-1',
            worktreeId: 'main',
            agentId: 'claude-code',
          },
          { createdBy: 'test-user-id' },
        );
        await sessionManager.pauseSession(mainSession.id, 'user');

        const response = await callTool(app, mcpSessionId, 'close_session', {
          sessionId: mainSession.id,
        }, nextId++);
        const data = parseToolResult(response) as { deleted: boolean };

        expect(response.result?.isError).toBeUndefined();
        expect(data.deleted).toBe(true);
        expect(await sessionManager.resolvePausedMessageTarget(mainSession.id)).toBeNull();
      });
    });
  });

  // ===========================================================================
  // remove_worktree
  // ===========================================================================

  describe('remove_worktree', () => {
    // Paths under the repositories dir (TEST_CONFIG_DIR/repositories/) so
    // validateWorktreePath's boundary check passes.
    const REPOS_DIR = `${TEST_CONFIG_DIR}/repositories`;
    const WT_REPO_PATH = `${REPOS_DIR}/test-repo`;
    const WT_WORKTREE_PATH = `${REPOS_DIR}/test-repo/worktrees/wt-1`;

    /**
     * Helper to set up a RepositoryManager with a test repository,
     * insert worktree records for path validation, and re-mount the MCP app.
     */
    async function setupForDeletion(opts: {
      repoId?: string;
      repoPath?: string;
      worktreePaths?: string[];
    } = {}): Promise<void> {
      const repoId = opts.repoId ?? 'test-repo';
      const repoPath = opts.repoPath ?? WT_REPO_PATH;
      const worktreePaths = opts.worktreePaths ?? [WT_WORKTREE_PATH];

      // Worktree paths get a `.keep` marker so the directory exists on
      // memfs — `WorktreeService.removeWorktree` stats the worktree path
      // and would otherwise route to the orphan-recovery branch, bypassing
      // the mocked `git worktree remove`.
      const fsEntries: Record<string, string> = {
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        [`${repoPath}/.git/HEAD`]: 'ref: refs/heads/main',
      };
      for (const wtPath of worktreePaths) {
        fsEntries[`${wtPath}/.keep`] = '';
      }
      setupMemfs(fsEntries);
      process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

      const db = getDatabase();

      // Register repository. Name uses slug-safe characters only (no spaces)
      // because SessionManager uses the name as the data-scope slug.
      const sqliteRepoRepo = new SqliteRepositoryRepository(db);
      await sqliteRepoRepo.save({
        id: repoId,
        name: 'test-repo',
        path: repoPath,
        createdAt: new Date().toISOString(),
        orchestratorSessionIds: [],
        clonedSourceRepoPath: null,
      });
      repositoryManager = await RepositoryManager.create({
        jobQueue: testJobQueue,
        repository: sqliteRepoRepo,
      });

      // Insert worktree records so isWorktreeOf returns true
      const worktreeRepo = new SqliteWorktreeRepository(db);
      for (let i = 0; i < worktreePaths.length; i++) {
        await worktreeRepo.save({
          id: `wt-${i}`,
          repositoryId: repoId,
          path: worktreePaths[i],
          indexNumber: i + 1,
          createdAt: new Date().toISOString(),
        });
      }

      // No callback wiring needed — SessionManager was constructed with
      // repositoryLookup/repositoryEnvLookup that route through
      // repositoryManager for slug/name/path.
      await remountMcpApp();
    }

    describe('a session declared in the bootstrap config', () => {
      async function sessionAtWorktree(worktreeId: string): Promise<string> {
        const session = await sessionManager.createSession(
          { type: 'worktree', locationPath: WT_WORKTREE_PATH, repositoryId: 'test-repo', worktreeId, agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        return session.id;
      }

      async function expectRefused(target: string, all: string[]): Promise<void> {
        mockGit.removeWorktree.mockImplementation(async () => {});
        const rowsBefore = await Promise.all(all.map((id) => sessionRepositoryForManager.findById(id)));
        const jobsBefore = await testJobQueue.countJobs();
        const killedBefore = ptyFactory.instances.map((pty) => pty.killed);

        const response = await callTool(app, mcpSessionId, 'remove_worktree', { sessionId: target, force: true }, nextId++);

        expect(response.result?.isError).toBe(true);
        expect((parseToolResult(response) as { error: string }).error).toBe(MANAGED_REFUSAL);
        expect(mockGit.removeWorktree).not.toHaveBeenCalled();
        expect(await Promise.all(all.map((id) => sessionRepositoryForManager.findById(id)))).toEqual(rowsBefore);
        expect(await testJobQueue.countJobs()).toBe(jobsBefore);
        expect(ptyFactory.instances.map((pty) => pty.killed)).toEqual(killedBefore);
      }

      it('is refused, with nothing killed, written or queued', async () => {
        await setupForDeletion();
        const sessionId = await sessionAtWorktree('feature-branch');
        await remountMcpApp({ isManagedSession: (id) => id === sessionId });

        await expectRefused(sessionId, [sessionId]);
      });

      for (const state of ['live', 'paused'] as const) {
        it(`is refused when it is ${state} at the worktree path and is not the target`, async () => {
          await setupForDeletion();
          const target = await sessionAtWorktree('feature-branch');
          const other = await sessionAtWorktree('feature-branch-2');
          if (state === 'paused') await sessionManager.pauseSession(other, 'user');
          await remountMcpApp({ isManagedSession: (id) => id === other });

          await expectRefused(target, [target, other]);
        });
      }

      it('leaves an unauthorized caller with the authorization error', async () => {
        await setupForDeletion();
        const sessionId = await sessionAtWorktree('feature-branch');
        const registry = new McpTokenRegistry();
        const token = registry.mint({ sessionId: 'caller-session', workerId: 'caller-worker', userId: 'another-user' });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry, isManagedSession: () => true });

        const response = await callTool(app, mcpSessionId, 'remove_worktree', { sessionId }, nextId++, {
          Authorization: `Bearer ${token}`,
        });

        expect((parseToolResult(response) as { error: string }).error).toContain('MCP caller identity mismatch');
      });

      it('does not keep the worktree of a session made by hand from being removed', async () => {
        await setupForDeletion();
        const sessionId = await sessionAtWorktree('feature-branch');
        await remountMcpApp({ isManagedSession: (id) => id === 'another-session' });
        mockGit.removeWorktree.mockImplementation(async () => {});

        const response = await callTool(app, mcpSessionId, 'remove_worktree', { sessionId }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(sessionManager.getSession(sessionId)).toBeUndefined();
      });
    });

    it('should return error for non-existent session', async () => {
      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: 'non-existent',
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Session not found');
    });

    it('should return error for non-worktree session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('not a worktree session');
    });

    it('should return error when repository is not found', async () => {
      // After Stage 2 of session-data-path refactor, worktree session creation
      // fails fast with RepositoryNotFoundError if the repository is unknown.
      // See docs/design/session-data-path.md §6.
      await expect(
        sessionManager.createSession({
          type: 'worktree',
          locationPath: WT_WORKTREE_PATH,
          repositoryId: 'non-existent-repo',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        }),
      ).rejects.toThrow('Repository not found');
    });

    it('should return error for main worktree session', async () => {
      await setupForDeletion();

      // locationPath === repo.path makes isMainWorktree true
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_REPO_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('Cannot remove the main worktree');
    });

    it('should return error when deletion is already in progress', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      _getDeletionsInProgress().add(WT_WORKTREE_PATH);

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('already in progress');

      _getDeletionsInProgress().delete(WT_WORKTREE_PATH);
    });

    // `isPausing` stands for a pause held in flight; the lock acquire and the
    // tool's mapping are the real ones. Failed on unmodified main (580daaa7):
    // the worktree was removed.
    it('should refuse while the session is pausing and keep the worktree', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      mockGit.removeWorktree.mockImplementation(async () => {});
      mockGit.removeWorktree.mockClear();
      const pausing = spyOn(sessionManager, 'isPausing').mockReturnValue(true);

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      pausing.mockRestore();

      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toBe(`Session ${session.id} is pausing`);
      expect(mockGit.removeWorktree).not.toHaveBeenCalled();
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('should successfully remove worktree and delete session', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      mockGit.removeWorktree.mockImplementation(async () => {});

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as {
        sessionId: string;
        worktreePath: string;
        removed: boolean;
        openPrCheck?: string;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessionId).toBe(session.id);
      expect(data.worktreePath).toBe(WT_WORKTREE_PATH);
      expect(data.removed).toBe(true);
      // The check ran (no force, branch resolved, no PR found) -- reported
      // explicitly rather than indistinguishable from a skipped check
      // (Issue #1295).
      expect(data.openPrCheck).toBe('passed');

      // Session should be deleted by deleteWorktree
      expect(sessionManager.getSession(session.id)).toBeUndefined();
    });

    it('should preserve session when worktree removal fails', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      mockGit.removeWorktree.mockImplementation(async () => {
        throw new Error('Worktree has uncommitted changes');
      });

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);

      expect(response.result?.isError).toBe(true);

      // Session should be preserved for retry
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('should block deletion when branch has an open PR', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      mockFindOpenPullRequest.mockImplementation(async () => ({
        number: 123,
        title: 'Add new feature',
      }));

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('WARNING: Cannot remove worktree.');
      expect(data.error).toContain('open PR #123');
      expect(data.error).toContain('Merge or close the PR first, then retry.');

      // Session should be preserved
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('should allow deletion with force=true even when branch has an open PR', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      mockFindOpenPullRequest.mockImplementation(async () => ({
        number: 456,
        title: 'Important PR',
      }));

      mockGit.removeWorktree.mockImplementation(async () => {});

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
        force: true,
      }, nextId++);
      const data = parseToolResult(response) as {
        sessionId: string;
        removed: boolean;
        openPrCheck?: string;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.removed).toBe(true);
      expect(mockFindOpenPullRequest).not.toHaveBeenCalled();
      // The skip is reported explicitly, never silent (Issue #1295).
      expect(data.openPrCheck).toBe('skipped-force');
    });

    it('should block deletion when PR check fails, naming it an infrastructure failure not an open PR (Issue #1295)', async () => {
      await setupForDeletion();

      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: WT_WORKTREE_PATH,
        repositoryId: 'test-repo',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      mockFindOpenPullRequest.mockImplementation(async () => {
        throw new Error('gh: command not found');
      });

      const response = await callTool(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      // Polarity (Issue #1295): the old wording ("Failed to check for open
      // PRs ... Cannot proceed with deletion") read as a protective refusal
      // when it is in fact an infrastructure failure; errorResult carries
      // only the message, not errorType, so this is where the distinction
      // must be visible.
      expect(data.error).toMatch(/did not run/);
      expect(data.error).not.toContain('has open PR #');

      // Session should be preserved
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // Issue #885: authentication / elevation for gh CLI
    // -----------------------------------------------------------------------
    //
    // remove_worktree must resolve the session's `createdBy` (a users.id
    // UUID) to its OS `username` via `userRepository.findById` and pass
    // that through to `deleteWorktree` as `requestUsername`, which then
    // forwards it to the injected `findOpenPullRequest` (the gh CLI
    // open-PR check). Mirrors the resolution pattern already covered for
    // `run_process` (Issue #879) and `delegate_to_worktree` (Issue #844).
    // The MCP caller-auth binding (whether the MCP caller owns
    // `sessionId`) is deferred to #878.
    describe('authentication / elevation (Issue #885)', () => {
      it('plumbs resolved OS username when session createdBy resolves to a registered user', async () => {
        await setupForDeletion();
        const alice = await userRepository.upsertByOsUid(9201, 'alice', '/home/alice');
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch',
            agentId: 'claude-code',
          },
          { createdBy: alice.id },
        );

        mockGit.removeWorktree.mockImplementation(async () => {});

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: session.id,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        // findOpenPullRequest is the gh-CLI call that receives the
        // resolved username via deleteWorktree's requestUsername plumbing.
        expect(mockFindOpenPullRequest).toHaveBeenCalledTimes(1);
        const [, , requestUsername] = mockFindOpenPullRequest.mock.calls[0];
        expect(requestUsername).toBe('alice');
      });

      it('passes null requestUsername when session has no createdBy (legacy)', async () => {
        await setupForDeletion();
        // createSession without context omits createdBy entirely.
        const session = await sessionManager.createSession({
          type: 'worktree',
          locationPath: WT_WORKTREE_PATH,
          repositoryId: 'test-repo',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });

        mockGit.removeWorktree.mockImplementation(async () => {});

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: session.id,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(mockFindOpenPullRequest).toHaveBeenCalledTimes(1);
        const [, , requestUsername] = mockFindOpenPullRequest.mock.calls[0];
        expect(requestUsername).toBeNull();
      });

      it('passes null requestUsername when session createdBy UUID does not resolve to a user', async () => {
        await setupForDeletion();
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch',
            agentId: 'claude-code',
          },
          { createdBy: 'orphan-uuid-not-in-users-table' },
        );

        mockGit.removeWorktree.mockImplementation(async () => {});

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: session.id,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(mockFindOpenPullRequest).toHaveBeenCalledTimes(1);
        const [, , requestUsername] = mockFindOpenPullRequest.mock.calls[0];
        expect(requestUsername).toBeNull();
      });
    });

    describe('session with no owner account in multi-user mode', () => {
      let originalAuthMode: typeof serverConfig.AUTH_MODE;

      beforeEach(() => {
        originalAuthMode = serverConfig.AUTH_MODE;
      });

      afterEach(() => {
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
      });

      it.each([
        ['has no createdBy', undefined],
        ['has a createdBy that matches no user', 'orphan-uuid-not-in-users-table'],
      ])('refuses removal when the session %s, without any git or deletion call', async (_label, createdBy) => {
        await setupForDeletion();
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch',
            agentId: 'claude-code',
          },
          { createdBy },
        );
        const deleteWorktreeSpy = mock((...args: Parameters<typeof deleteWorktree>) => deleteWorktree(...args));
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
        await remountMcpApp({ deleteWorktree: deleteWorktreeSpy });
        mockGit.git.mockClear();
        mockGit.getCurrentBranch.mockClear();
        mockGit.removeWorktree.mockClear();

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: session.id,
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toBe('This session has no owner account. Remove the worktree from the web UI.');
        expect(deleteWorktreeSpy).not.toHaveBeenCalled();
        expect(mockFindOpenPullRequest).not.toHaveBeenCalled();
        expect(mockGit.git).not.toHaveBeenCalled();
        expect(mockGit.getCurrentBranch).not.toHaveBeenCalled();
        expect(mockGit.removeWorktree).not.toHaveBeenCalled();
        expect(sessionManager.getSession(session.id)).toBeDefined();
      });
    });

    // -----------------------------------------------------------------------
    // Issue #1295: no caller-identity fallback for the precheck
    // -----------------------------------------------------------------------
    //
    // There is no fallback to the MCP caller's own identity when the
    // target session's owner is unresolvable: `checkCallerOwnsSession`
    // (called above, at step 1) already rejects any presented token whose
    // `userId` does not literally equal the claimed session's `createdBy`,
    // in every mcpAuthMode. Since an ownerless session's `createdBy` can
    // never equal a real caller's `userId`, the only way to reach this
    // handler with such a session is a TOKENLESS caller -- who has no
    // identity to fall back to. This test documents that reachable shape:
    // a caller that DOES present a token is refused before the open-PR
    // check (findOpenPullRequest) ever runs.
    describe('ownerless session + a presented token (Issue #1295)', () => {
      it('is refused by the identity check before findOpenPullRequest is called', async () => {
        await setupForDeletion();
        const carol = await userRepository.upsertByOsUid(9301, 'carol', '/home/carol');

        // Target session has no resolvable owner.
        const session = await sessionManager.createSession({
          type: 'worktree',
          locationPath: WT_WORKTREE_PATH,
          repositoryId: 'test-repo',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });

        const registry = new McpTokenRegistry();
        const token = registry.mint({
          sessionId: 'caller-session',
          workerId: 'caller-worker',
          userId: carol.id,
        });
        await remountMcpApp({ mcpTokenRegistry: registry });

        const response = await callTool(
          app,
          mcpSessionId,
          'remove_worktree',
          { sessionId: session.id },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('MCP caller identity mismatch');
        expect(mockFindOpenPullRequest).not.toHaveBeenCalled();
        expect(sessionManager.getSession(session.id)).toBeDefined();
      });
    });

    // -----------------------------------------------------------------------
    // Issue #2335 (CodeRabbit finding): remove_worktree has a live MCP
    // caller, so the cleanup hook's caller-command context must carry that
    // caller's own session id instead of always logging unattributed.
    // -----------------------------------------------------------------------
    describe('callerSessionId threading (Issue #2335)', () => {
      it("passes the real MCP caller's own session id to deleteWorktree's callerSessionId param", async () => {
        await setupForDeletion();
        const dave = await userRepository.upsertByOsUid(9401, 'dave', '/home/dave');
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch',
            agentId: 'claude-code',
          },
          { createdBy: dave.id },
        );

        mockGit.removeWorktree.mockImplementation(async () => {});

        const deleteWorktreeSpy = mock((...args: Parameters<typeof deleteWorktree>) => deleteWorktree(...args));

        const registry = new McpTokenRegistry();
        const token = registry.mint({
          sessionId: 'caller-session-dave',
          workerId: 'caller-worker-dave',
          userId: dave.id,
        });
        await remountMcpApp({ mcpTokenRegistry: registry, deleteWorktree: deleteWorktreeSpy });

        const response = await callTool(
          app,
          mcpSessionId,
          'remove_worktree',
          { sessionId: session.id },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBeUndefined();
        expect(deleteWorktreeSpy).toHaveBeenCalledTimes(1);
        const [params] = deleteWorktreeSpy.mock.calls[0];
        expect(params.callerSessionId).toBe('caller-session-dave');
      });
    });

    // -----------------------------------------------------------------------
    // Issue #2316: remove_worktree reaches a paused worktree session too,
    // without resuming it.
    // -----------------------------------------------------------------------
    describe('paused session (Issue #2316)', () => {
      async function pausedWorktreeSession(): Promise<{ sessionId: string }> {
        await setupForDeletion();
        const session = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch',
            agentId: 'claude-code',
          },
          { createdBy: 'test-user-id' },
        );
        await sessionManager.pauseSession(session.id, 'user');
        return { sessionId: session.id };
      }

      it('removes the worktree and deletes the paused row, without resuming it', async () => {
        const { sessionId } = await pausedWorktreeSession();
        expect((await sessionManager.resolvePausedMessageTarget(sessionId))?.session.pausedAt).toBeDefined();

        mockGit.removeWorktree.mockImplementation(async () => {});
        const resumeSpy = jest.spyOn(sessionManager, 'resumeSession');
        try {
          const response = await callTool(app, mcpSessionId, 'remove_worktree', {
            sessionId,
          }, nextId++);
          const data = parseToolResult(response) as { removed: boolean };

          expect(response.result?.isError).toBeUndefined();
          expect(data.removed).toBe(true);
          expect(resumeSpy).not.toHaveBeenCalled();
          expect(await sessionManager.resolvePausedMessageTarget(sessionId)).toBeNull();
        } finally {
          resumeSpy.mockRestore();
        }
      });

      it('is refused when the caller does not own the paused session (enforce), leaving the worktree and row untouched', async () => {
        const { sessionId } = await pausedWorktreeSession();

        const registry = new McpTokenRegistry();
        const other = await userRepository.upsertByOsUid(9402, 'eve', '/home/eve');
        const token = registry.mint({
          sessionId: 'caller-session',
          workerId: 'caller-worker',
          userId: other.id,
        });
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

        const response = await callTool(
          app,
          mcpSessionId,
          'remove_worktree',
          { sessionId },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('MCP caller identity mismatch');
        expect(mockGit.removeWorktree).not.toHaveBeenCalled();
        expect((await sessionManager.resolvePausedMessageTarget(sessionId))?.session.pausedAt).toBeDefined();
      });

      it('refuses removal of a paused main-worktree session, leaving the row paused', async () => {
        await setupForDeletion();
        const mainSession = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_REPO_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'main',
            agentId: 'claude-code',
          },
          { createdBy: 'test-user-id' },
        );
        await sessionManager.pauseSession(mainSession.id, 'user');

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: mainSession.id,
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Cannot remove the main worktree');
        expect((await sessionManager.resolvePausedMessageTarget(mainSession.id))?.session.pausedAt).toBeDefined();
      });

      it('preserves the paused row when the worktree removal fails', async () => {
        const { sessionId } = await pausedWorktreeSession();

        mockGit.removeWorktree.mockImplementation(async () => {
          throw new Error('Worktree has uncommitted changes');
        });

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId,
        }, nextId++);

        expect(response.result?.isError).toBe(true);
        expect((await sessionManager.resolvePausedMessageTarget(sessionId))?.session.pausedAt).toBeDefined();
      });

      it('deletes both a live and a paused session sharing the same worktree path', async () => {
        await setupForDeletion();
        const liveSession = await sessionManager.createSession({
          type: 'worktree',
          locationPath: WT_WORKTREE_PATH,
          repositoryId: 'test-repo',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });
        const pausedSession = await sessionManager.createSession(
          {
            type: 'worktree',
            locationPath: WT_WORKTREE_PATH,
            repositoryId: 'test-repo',
            worktreeId: 'feature-branch-2',
            agentId: 'claude-code',
          },
          { createdBy: 'test-user-id' },
        );
        await sessionManager.pauseSession(pausedSession.id, 'user');

        mockGit.removeWorktree.mockImplementation(async () => {});

        const response = await callTool(app, mcpSessionId, 'remove_worktree', {
          sessionId: liveSession.id,
        }, nextId++);
        const data = parseToolResult(response) as { removed: boolean };

        expect(response.result?.isError).toBeUndefined();
        expect(data.removed).toBe(true);
        expect(sessionManager.getSession(liveSession.id)).toBeUndefined();
        expect(await sessionManager.resolvePausedMessageTarget(pausedSession.id)).toBeNull();
      });
    });
  });

  // ===========================================================================
  // Timer tools (create_timer, list_timers, delete_timer, reset_timer)
  // ===========================================================================

  describe('timer tools', () => {
    // Helper: create a session with an agent worker and return both IDs
    async function createSessionWithWorker(): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const workerId = session.workers.find((w) => w.type === 'agent')!.id;
      return { sessionId: session.id, workerId };
    }

    describe('create_timer run_process wake-up guard', () => {
      function fakeProcess(sessionId: string, workerId: string, status: 'running' | 'exited'): InteractiveProcessInfo {
        return {
          id: `proc-${sessionId}-${status}`,
          sessionId,
          workerId,
          command: 'sleep 60',
          status,
          startedAt: new Date().toISOString(),
          outputMode: 'pty',
        };
      }

      // Honors the sessionId argument like the real listProcesses, so a guard that
      // forgets to scope by session sees the other session's process.
      function stubProcesses(all: InteractiveProcessInfo[]) {
        return jest
          .spyOn(interactiveProcessManager, 'listProcesses')
          .mockImplementation((sessionId?: string) =>
            sessionId === undefined ? all : all.filter((p) => p.sessionId === sessionId),
          );
      }

      it('refuses a short timer without backoff while this session has a running process', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess(sessionId, workerId, 'running')]);
        const createSpy = jest.spyOn(timerManager, 'createTimer');
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 119, action: 'wait',
          }, nextId++);
          const data = parseToolResult(response) as { error: string };

          expect(response.result?.isError).toBe(true);
          expect(data.error).toBe(
            'This process reports back on its own: its remaining output and its exit arrive as new turns, bounded by its timeoutSeconds. Do not poll get_session_status or list_processes, and do not create a timer to wait for it. End your turn; if the process is waiting for input, answer it with write_process_response instead of a timer.',
          );
          expect(data.error).toBe(TIMER_REFUSED_PROCESS_RUNNING);
          expect(data.error).toContain(PROCESS_WAKES_ITSELF);
          expect(createSpy).not.toHaveBeenCalled();
          expect(timerManager.listTimers(sessionId)).toHaveLength(0);
        } finally {
          spy.mockRestore();
          createSpy.mockRestore();
        }
      });

      it('accepts the timer when the session has no running process', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 30, action: 'wait',
          }, nextId++);
          expect(response.result?.isError).toBeUndefined();
          expect(timerManager.listTimers(sessionId)).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });

      it('accepts the timer at exactly the threshold', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess(sessionId, workerId, 'running')]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 120, action: 'wait',
          }, nextId++);
          expect(response.result?.isError).toBeUndefined();
          expect(timerManager.listTimers(sessionId)).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });

      it('accepts a short timer when backoffFactor is given', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess(sessionId, workerId, 'running')]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 30, action: 'wait', backoffFactor: 2,
          }, nextId++);
          expect(response.result?.isError).toBeUndefined();
          expect(timerManager.listTimers(sessionId)).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });

      it('refuses a short timer with backoffFactor 1 because that is a flat timer', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess(sessionId, workerId, 'running')]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 30, action: 'wait', backoffFactor: 1,
          }, nextId++);
          expect(response.result?.isError).toBe(true);
          expect(timerManager.listTimers(sessionId)).toHaveLength(0);
        } finally {
          spy.mockRestore();
        }
      });

      it('does not refuse for a process that has exited', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess(sessionId, workerId, 'exited')]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 30, action: 'wait',
          }, nextId++);
          expect(response.result?.isError).toBeUndefined();
        } finally {
          spy.mockRestore();
        }
      });

      it('does not refuse for a running process of another session', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = stubProcesses([fakeProcess('some-other-session', 'other-worker', 'running')]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 30, action: 'wait',
          }, nextId++);
          expect(response.result?.isError).toBeUndefined();
        } finally {
          spy.mockRestore();
        }
      });

      it('advertises the refusal in the tool description', async () => {
        const listRes = await app.request('/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            'Mcp-Session-Id': mcpSessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
        });
        const listBody = (await listRes.json()) as {
          result?: { tools?: Array<{ name: string; description?: string }> };
        };
        const description = listBody.result?.tools?.find((t) => t.name === 'create_timer')?.description;
        expect(description).toContain(
          'Refused while this session has a running run_process and intervalSeconds is under 120 and no backoffFactor above 1: that process wakes you itself.',
        );
      });
    });

    describe('create_timer', () => {
      it('refuses a session that is pausing and creates no timer', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const pausingSpy = jest.spyOn(sessionManager, 'isPausing').mockReturnValue(true);
        const createSpy = jest.spyOn(timerManager, 'createTimer');
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, intervalSeconds: 60, action: 'x',
          }, nextId++);
          const data = parseToolResult(response) as { error: string };
          expect(response.result?.isError).toBe(true);
          expect(data.error).toContain('is pausing');
          expect(createSpy).not.toHaveBeenCalled();
          expect(timerManager.listTimers(sessionId)).toHaveLength(0);
        } finally {
          pausingSpy.mockRestore();
          createSpy.mockRestore();
        }
      });

      it('reset_timer during the pausing window leaves the suspended timer suspended', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++)) as { timerId: string };
        timerManager.suspendTimersBySession(sessionId);
        const pausingSpy = jest.spyOn(sessionManager, 'isPausing').mockReturnValue(true);
        try {
          const response = await callTool(app, mcpSessionId, 'reset_timer', { timerId: created.timerId }, nextId++);
          expect(response.result?.isError).toBeUndefined();
          expect(timerManager.listTimers(sessionId)[0]?.suspendedAt).toBeDefined();
        } finally {
          pausingSpy.mockRestore();
        }
      });

      it('still creates a timer for a live non-pausing session (positive control)', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        expect(sessionManager.isPausing(sessionId)).toBe(false);
        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++);
        expect(response.result?.isError).toBeUndefined();
        expect(timerManager.listTimers(sessionId)).toHaveLength(1);
      });

      it('should create a timer and return timer details', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId,
          workerId,
          intervalSeconds: 60,
          action: 'Check CI status',
        }, nextId++);

        const data = parseToolResult(response) as {
          timerId: string;
          sessionId: string;
          workerId: string;
          intervalSeconds: number;
          action: string;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.timerId).toBeDefined();
        expect(typeof data.timerId).toBe('string');
        expect(data.sessionId).toBe(sessionId);
        expect(data.workerId).toBe(workerId);
        expect(data.intervalSeconds).toBe(60);
        expect(data.action).toBe('Check CI status');
      });

      it('should return error for non-existent session', async () => {
        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId: 'non-existent-session',
          workerId: 'some-worker',
          intervalSeconds: 60,
          action: 'Check CI status',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Session non-existent-session not found');
      });

      it('should return error for non-existent worker', async () => {
        const { sessionId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId,
          workerId: 'non-existent-worker',
          intervalSeconds: 60,
          action: 'Check CI status',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Worker non-existent-worker not found');
      });

      it('should return error when interval is below minimum', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId,
          workerId,
          intervalSeconds: 5,
          action: 'Too frequent',
        }, nextId++);

        // The zod schema enforces min(10), so this may be caught at validation level
        // or by the TimerManager. Either way it should be an error.
        if (response.error) {
          expect(response.error).toBeDefined();
        } else {
          expect(response.result?.isError).toBe(true);
        }
      });

      it('should return error when workerId targets a git-diff worker', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });

        // Find the git-diff worker created by default (not PTY-backed)
        const gitDiffWorker = session.workers.find((w) => w.type === 'git-diff');
        expect(gitDiffWorker).toBeDefined();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId: session.id,
          workerId: gitDiffWorker!.id,
          intervalSeconds: 60,
          action: 'Check CI status',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('cannot receive notifications');
        expect(data.error).toContain('requires an agent or embedded-agent worker');
      });

      it('should create a timer when workerId targets a deactivated embedded-agent worker (Issue #1574: notification-target parity)', async () => {
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        const embeddedWorker = await sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
        });
        expect(embeddedWorker).toBeDefined();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId: session.id,
          workerId: embeddedWorker!.id,
          intervalSeconds: 60,
          action: 'Check CI status',
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        const data = parseToolResult(response) as { timerId: string };
        expect(data.timerId).toBeDefined();
      });

      it('should accept backoffFactor and maxIntervalSeconds and report them with nextFireAt', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'wait for a human',
          backoffFactor: 2, maxIntervalSeconds: 600,
        }, nextId++);
        const data = parseToolResult(response) as {
          backoffFactor: number;
          maxIntervalSeconds: number;
          nextFireAt: string;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.backoffFactor).toBe(2);
        expect(data.maxIntervalSeconds).toBe(600);
        expect(Number.isNaN(Date.parse(data.nextFireAt))).toBe(false);
      });

      it('should default to a fixed interval when no backoff is given', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++);
        const data = parseToolResult(response) as { backoffFactor: number; maxIntervalSeconds: number };

        expect(data.backoffFactor).toBe(1);
        expect(data.maxIntervalSeconds).toBe(86400);
      });

      it('should reject backoffFactor below 1 at the input schema', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x', backoffFactor: 0.5,
        }, nextId++);

        expect(response.result?.isError).toBe(true);
        expect(timerManager.listTimers(sessionId)).toHaveLength(0);
      });

      it('should reject maxIntervalSeconds without backoffFactor', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x', maxIntervalSeconds: 600,
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('maxIntervalSeconds has no effect without backoffFactor > 1');
      });

      it('should reject maxIntervalSeconds below intervalSeconds', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x', backoffFactor: 2, maxIntervalSeconds: 30,
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('below intervalSeconds');
      });
    });

    describe('one-shot timer (create_timer with fireAt)', () => {
      const inOneHour = () => new Date(Date.now() + 3600 * 1000).toISOString();

      it('creates a one-shot and returns fireAt and nextFireAt without interval fields', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const fireAt = inOneHour();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, fireAt, action: 'remind me',
        }, nextId++);
        const data = parseToolResult(response) as Record<string, unknown>;

        expect(response.result?.isError).toBeUndefined();
        expect(data.fireAt).toBe(fireAt);
        expect(data.nextFireAt).toBe(fireAt);
        expect(data.kind).toBe('once');
        expect(data).not.toHaveProperty('intervalSeconds');
        expect(data).not.toHaveProperty('backoffFactor');
        expect(timerManager.listTimers(sessionId)).toHaveLength(1);
      });

      it('both options refused', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, fireAt: inOneHour(), action: 'x',
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toBe('Give either intervalSeconds or fireAt, not both.');
        expect(timerManager.listTimers(sessionId)).toHaveLength(0);
      });

      it('neither refused', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, action: 'x',
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toBe('Give either intervalSeconds or fireAt, not both.');
        expect(timerManager.listTimers(sessionId)).toHaveLength(0);
      });

      it('backoff with fireAt refused', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        for (const extra of [{ backoffFactor: 2 }, { maxIntervalSeconds: 600 }]) {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, fireAt: inOneHour(), action: 'x', ...extra,
          }, nextId++);
          const data = parseToolResult(response) as { error: string };

          expect(response.result?.isError).toBe(true);
          expect(data.error).toBe('backoffFactor and maxIntervalSeconds apply only to an interval timer.');
        }
        expect(timerManager.listTimers(sessionId)).toHaveLength(0);
      });

      it('surfaces the fireAt validation text as an error result', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, fireAt: '2027-02-30T00:00:00Z', action: 'x',
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toBe('fireAt is not a real date: 2027-02-30T00:00:00Z.');
      });

      it('is not refused while a run_process is running (the refusal is for the interval form)', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const spy = jest
          .spyOn(interactiveProcessManager, 'listProcesses')
          .mockReturnValue([
            { id: 'p', sessionId, workerId, command: 'sleep 60', status: 'running', startedAt: new Date().toISOString(), outputMode: 'pty' },
          ] as InteractiveProcessInfo[]);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, fireAt: inOneHour(), action: 'x',
          }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          expect(timerManager.listTimers(sessionId)).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      });

      it('still refuses a session that is pausing', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const pausingSpy = jest.spyOn(sessionManager, 'isPausing').mockReturnValue(true);
        try {
          const response = await callTool(app, mcpSessionId, 'create_timer', {
            sessionId, workerId, fireAt: inOneHour(), action: 'x',
          }, nextId++);

          expect(response.result?.isError).toBe(true);
          expect(timerManager.listTimers(sessionId)).toHaveLength(0);
        } finally {
          pausingSpy.mockRestore();
        }
      });

      it('reset refused', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, fireAt: inOneHour(), action: 'x',
        }, nextId++)) as { timerId: string };

        const response = await callTool(app, mcpSessionId, 'reset_timer', { timerId: created.timerId }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toBe('A one-shot timer cannot be reset. Delete it and create a new one.');
        expect(timerManager.listTimers(sessionId)).toHaveLength(1);
      });

      it('list_timers shows kind, fireAt, nextFireAt and createdAt, and no interval fields', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const fireAt = inOneHour();
        await callTool(app, mcpSessionId, 'create_timer', { sessionId, workerId, fireAt, action: 'remind me' }, nextId++);

        const response = await callTool(app, mcpSessionId, 'list_timers', { sessionId }, nextId++);
        const data = parseToolResult(response) as { timers: Array<Record<string, unknown>> };

        expect(data.timers).toHaveLength(1);
        expect(data.timers[0]).toMatchObject({ sessionId, workerId, kind: 'once', action: 'remind me', fireAt, nextFireAt: fireAt });
        expect(typeof data.timers[0].id).toBe('string');
        expect(typeof data.timers[0].createdAt).toBe('string');
        expect(data.timers[0]).not.toHaveProperty('intervalSeconds');
        expect(data.timers[0]).not.toHaveProperty('suspendedAt');

        timerManager.suspendTimersBySession(sessionId);
        const paused = parseToolResult(await callTool(app, mcpSessionId, 'list_timers', { sessionId }, nextId++)) as {
          timers: Array<Record<string, unknown>>;
        };
        expect(typeof paused.timers[0].suspendedAt).toBe('string');
      });

      it('the tool descriptions no longer call timers periodic-only and describe fireAt', async () => {
        const listResponse = await app.request('/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            'Mcp-Session-Id': mcpSessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
        });
        const body = (await listResponse.json()) as { result?: { tools?: Array<{ name: string; description?: string }> } };
        const tools = body.result?.tools ?? [];
        const create = tools.find((t) => t.name === 'create_timer')?.description ?? '';
        const list = tools.find((t) => t.name === 'list_timers')?.description ?? '';

        expect(create).toContain('fireAt');
        expect(list).not.toContain('periodic');
      });
    });

    describe('list_timers', () => {
      it('should return empty array when no timers exist', async () => {
        const response = await callTool(app, mcpSessionId, 'list_timers', {}, nextId++);
        const data = parseToolResult(response) as { timers: unknown[] };

        expect(response.result?.isError).toBeUndefined();
        expect(data.timers).toEqual([]);
      });

      it('should list created timers', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        // Create two timers
        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'Action A',
        }, nextId++);
        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 120, action: 'Action B',
        }, nextId++);

        const response = await callTool(app, mcpSessionId, 'list_timers', {}, nextId++);
        const data = parseToolResult(response) as {
          timers: Array<{ sessionId: string; action: string }>;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.timers).toHaveLength(2);
      });

      it('should filter timers by sessionId', async () => {
        const s1 = await createSessionWithWorker();
        const s2 = await createSessionWithWorker();

        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId: s1.sessionId, workerId: s1.workerId, intervalSeconds: 60, action: 'Session 1 timer',
        }, nextId++);
        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId: s2.sessionId, workerId: s2.workerId, intervalSeconds: 60, action: 'Session 2 timer',
        }, nextId++);

        // Filter by session 1
        const response = await callTool(app, mcpSessionId, 'list_timers', {
          sessionId: s1.sessionId,
        }, nextId++);
        const data = parseToolResult(response) as {
          timers: Array<{ sessionId: string; action: string }>;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.timers).toHaveLength(1);
        expect(data.timers[0].sessionId).toBe(s1.sessionId);
        expect(data.timers[0].action).toBe('Session 1 timer');
      });

      it('should report the effective interval and next fire time', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x', backoffFactor: 2,
        }, nextId++);

        const response = await callTool(app, mcpSessionId, 'list_timers', {}, nextId++);
        const data = parseToolResult(response) as {
          timers: Array<{ currentIntervalSeconds: number; nextFireAt: string; backoffFactor: number }>;
        };

        expect(data.timers).toHaveLength(1);
        expect(data.timers[0].currentIntervalSeconds).toBe(60);
        expect(data.timers[0].backoffFactor).toBe(2);
        expect(Number.isNaN(Date.parse(data.timers[0].nextFireAt))).toBe(false);
      });

      it('should show suspendedAt only while the session is paused', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++);
        type Listed = { timers: Array<{ suspendedAt?: string }> };
        const list = async () =>
          parseToolResult(await callTool(app, mcpSessionId, 'list_timers', {}, nextId++)) as Listed;

        expect((await list()).timers[0].suspendedAt).toBeUndefined();

        timerManager.suspendTimersBySession(sessionId);
        expect(typeof (await list()).timers[0].suspendedAt).toBe('string');

        timerManager.resumeTimersBySession(sessionId);
        expect((await list()).timers[0].suspendedAt).toBeUndefined();
      });
    });

    describe('delete_timer', () => {
      it('should delete an existing timer', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        // Create a timer
        const createResponse = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'To be deleted',
        }, nextId++);
        const created = parseToolResult(createResponse) as { timerId: string };

        // Delete it
        const deleteResponse = await callTool(app, mcpSessionId, 'delete_timer', {
          timerId: created.timerId,
        }, nextId++);
        const data = parseToolResult(deleteResponse) as { deleted: boolean };

        expect(deleteResponse.result?.isError).toBeUndefined();
        expect(data.deleted).toBe(true);

        // Verify it no longer appears in list
        const listResponse = await callTool(app, mcpSessionId, 'list_timers', {}, nextId++);
        const listData = parseToolResult(listResponse) as { timers: unknown[] };
        expect(listData.timers).toHaveLength(0);
      });

      it('discards the waiting notice of a deleted interval timer, and only that timer\'s', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++)) as { timerId: string };
        const row = (id: string, sourceId: string) => ({
          id, sessionId, workerId, kind: 'internal-timer' as const, paramsJson: '{}', sourceId,
          replyToSessionId: null, createdAt: new Date().toISOString(),
        });
        await deferredRepository.insert(row('r1', `timer:${created.timerId}`));
        await deferredRepository.insert(row('r2', 'timer:other'));

        const response = await callTool(app, mcpSessionId, 'delete_timer', { timerId: created.timerId }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(deferredRepository.rows.map((r) => r.sourceId)).toEqual(['timer:other']);
      });

      it('keeps the timer listed when the storage fails while discarding its waiting notice, and a retry removes both', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++)) as { timerId: string };
        await deferredRepository.insert({
          id: 'waiting-tick', sessionId, workerId, kind: 'internal-timer', paramsJson: '{}', sourceId: `timer:${created.timerId}`,
          replyToSessionId: null, createdAt: new Date().toISOString(),
        });
        // The failure is the storage's, one level below the session manager.
        const storage = spyOn(deferredRepository, 'deleteByIds').mockRejectedValueOnce(new Error('database is locked'));
        try {
          const failed = await callTool(app, mcpSessionId, 'delete_timer', { timerId: created.timerId }, nextId++);
          expect(failed.result?.isError).toBe(true);
          const listed = parseToolResult(await callTool(app, mcpSessionId, 'list_timers', {}, nextId++)) as { timers: Array<{ id: string }> };
          expect(listed.timers.map((t) => t.id)).toEqual([created.timerId]);
          expect(deferredRepository.rows.map((r) => r.id)).toEqual(['waiting-tick']);

          const retried = await callTool(app, mcpSessionId, 'delete_timer', { timerId: created.timerId }, nextId++);

          expect(retried.result?.isError).toBeUndefined();
          const after = parseToolResult(await callTool(app, mcpSessionId, 'list_timers', {}, nextId++)) as { timers: unknown[] };
          expect(after.timers).toHaveLength(0);
          expect(deferredRepository.rows).toHaveLength(0);
        } finally {
          storage.mockRestore();
        }
      });

      it('stops the timer from firing while its waiting notice is discarded, and re-arms it when the discard fails', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++)) as { timerId: string };
        const during: Array<string | undefined> = [];
        const storage = spyOn(deferredRepository, 'deleteByIds').mockImplementationOnce(async () => {
          // A tick recorded now would be missed by this discard: the timer must not be able to fire.
          during.push(timerManager.getTimer(created.timerId)?.suspendedAt);
          throw new Error('database is locked');
        });
        try {
          const failed = await callTool(app, mcpSessionId, 'delete_timer', { timerId: created.timerId }, nextId++);

          expect(failed.result?.isError).toBe(true);
          expect(during).toHaveLength(1);
          expect(typeof during[0]).toBe('string');
          expect(timerManager.getTimer(created.timerId)).toBeDefined();
          expect(timerManager.getTimer(created.timerId)?.suspendedAt).toBeUndefined();
        } finally {
          storage.mockRestore();
        }
      });

      async function intervalTimer() {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x',
        }, nextId++)) as { timerId: string };
        const tick = {
          id: 'late-tick', sessionId, workerId, kind: 'internal-timer' as const, paramsJson: '{}',
          sourceId: `timer:${created.timerId}`, replyToSessionId: null, createdAt: new Date().toISOString(),
        };
        return { sessionId, workerId, timerId: created.timerId, tick };
      }

      // Without the second discard this fails, and so does 'reports deleted when the second discard
      // fails, with one warning'.
      it('removes a tick that was recorded between the discard and the removal of the timer', async () => {
        const { timerId, tick } = await intervalTimer();
        let release!: () => void;
        const inserted = new Promise<void>((resolve) => { release = resolve; }).then(() => deferredRepository.insert(tick));
        const read = spyOn(deferredRepository, 'listBySession').mockImplementationOnce(async (id) => {
          // What the first discard sees was read before the insert commits.
          const seen = deferredRepository.rows.filter((r) => r.sessionId === id);
          release();
          await inserted;
          return seen;
        });
        try {
          const response = await callTool(app, mcpSessionId, 'delete_timer', { timerId }, nextId++);

          expect(parseToolResult(response)).toEqual({ deleted: true });
          expect(deferredRepository.rows).toEqual([]);
        } finally {
          read.mockRestore();
        }
      });

      it('reports deleted when the second discard fails, with one warning', async () => {
        const { sessionId, timerId } = await intervalTimer();
        const read = spyOn(deferredRepository, 'listBySession')
          .mockImplementationOnce(async () => deferredRepository.rows.filter((r) => r.sessionId === sessionId))
          .mockImplementationOnce(async () => { throw new Error('database is locked'); });
        const warn = spyOn(rootLogger, 'warn');
        warn.mockClear();
        try {
          const response = await callTool(app, mcpSessionId, 'delete_timer', { timerId }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          expect(parseToolResult(response)).toEqual({ deleted: true });
          expect(warn.mock.calls.filter((c) => String(c[1]) === 'Could not discard a waiting tick of the deleted timer')).toHaveLength(1);
          expect(timerManager.getTimer(timerId)).toBeUndefined();
        } finally {
          warn.mockRestore();
          read.mockRestore();
        }
      });

      it('discards nothing for a one-shot', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const created = parseToolResult(await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, fireAt: new Date(Date.now() + 3_600_000).toISOString(), action: 'x',
        }, nextId++)) as { timerId: string };
        await deferredRepository.insert({
          id: 'fired', sessionId, workerId, kind: 'internal-timer', paramsJson: '{}', sourceId: `timer:${created.timerId}`,
          replyToSessionId: null, createdAt: new Date().toISOString(),
        });

        const response = await callTool(app, mcpSessionId, 'delete_timer', { timerId: created.timerId }, nextId++);

        expect(parseToolResult(response)).toEqual({ deleted: true });
        expect(deferredRepository.rows.map((r) => r.id)).toEqual(['fired']);
      });

      it('should return error for non-existent timer', async () => {
        const response = await callTool(app, mcpSessionId, 'delete_timer', {
          timerId: 'non-existent-timer-id',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Timer not found');
      });
    });

    describe('reset_timer', () => {
      it('should reset an existing timer', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const createResponse = await callTool(app, mcpSessionId, 'create_timer', {
          sessionId, workerId, intervalSeconds: 60, action: 'x', backoffFactor: 2,
        }, nextId++);
        const created = parseToolResult(createResponse) as { timerId: string };

        const response = await callTool(app, mcpSessionId, 'reset_timer', { timerId: created.timerId }, nextId++);
        const data = parseToolResult(response) as {
          reset: boolean;
          nextFireAt: string;
          currentIntervalSeconds: number;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.reset).toBe(true);
        expect(data.currentIntervalSeconds).toBe(60);
        expect(Number.isNaN(Date.parse(data.nextFireAt))).toBe(false);
      });

      it('should return error for non-existent timer', async () => {
        const response = await callTool(app, mcpSessionId, 'reset_timer', {
          timerId: 'non-existent-timer-id',
        }, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Timer not found');
      });
    });
  });

  // ===========================================================================
  // Conditional wakeup tools (create_conditional_wakeup)
  // ===========================================================================

  describe('conditional wakeup tools', () => {
    describe('create_conditional_wakeup', () => {
      // The user lookup is a DEFERRED promise so the pause state can change
      // while the handler is suspended inside `resolveRequestUsername`.
      async function startWakeupWithDeferredLookup() {
        const owner = await userRepository.upsertByOsUid(9501, 'wakeup-owner', '/home/wakeup-owner');
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
          { createdBy: owner.id },
        );
        const workerId = session.workers.find((w) => w.type === 'agent')!.id;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let entered!: () => void;
        const lookupEntered = new Promise<void>((resolve) => { entered = resolve; });
        const realFindById = userRepository.findById.bind(userRepository);
        const findSpy = jest.spyOn(userRepository, 'findById').mockImplementation(async (id: string) => {
          entered();
          await gate;
          return realFindById(id);
        });
        const createSpy = jest.spyOn(conditionalWakeupManager, 'createWakeup');
        const pending = callTool(app, mcpSessionId, 'create_conditional_wakeup', {
          sessionId: session.id,
          workerId,
          intervalSeconds: 60,
          conditionScript: 'true',
          onTrueMessage: 'Condition met',
        }, nextId++);
        await lookupEntered;
        return {
          sessionId: session.id,
          pending,
          release,
          createSpy,
          restore: () => { findSpy.mockRestore(); createSpy.mockRestore(); },
        };
      }

      it('refuses when the session starts pausing during the username lookup', async () => {
        const h = await startWakeupWithDeferredLookup();
        const pausingSpy = jest.spyOn(sessionManager, 'isPausing').mockReturnValue(true);
        try {
          h.release();
          const response = await h.pending;
          const data = parseToolResult(response) as { error: string };
          expect(response.result?.isError).toBe(true);
          expect(data.error).toContain('is pausing');
          expect(h.createSpy).not.toHaveBeenCalled();
          expect(conditionalWakeupManager.listWakeups(h.sessionId)).toHaveLength(0);
        } finally {
          pausingSpy.mockRestore();
          h.restore();
        }
      });

      it('refuses with a deletion-specific message when the session is being deleted (CodeRabbit, Issue #2402: deleteWakeupsBySession is now async, widening the "being deleted but still exists in memory" window)', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });
        const workerId = session.workers.find((w) => w.type === 'agent')!.id;
        const deletingSpy = jest.spyOn(sessionManager, 'isDeleting').mockReturnValue(true);
        try {
          const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
            sessionId: session.id,
            workerId,
            intervalSeconds: 60,
            conditionScript: 'true',
            onTrueMessage: 'Condition met',
          }, nextId++);
          const data = parseToolResult(response) as { error: string };
          expect(response.result?.isError).toBe(true);
          expect(data.error).toContain('is being deleted');
          // Not the generic "not found" message -- the session is still
          // resolvable via `getSession` during this window.
          expect(data.error).not.toContain('not found');
          expect(conditionalWakeupManager.listWakeups(session.id)).toHaveLength(0);
        } finally {
          deletingSpy.mockRestore();
        }
      });

      it('refuses when the session leaves memory during the username lookup', async () => {
        const h = await startWakeupWithDeferredLookup();
        try {
          await sessionManager.deleteSession(h.sessionId);
          h.release();
          const response = await h.pending;
          const data = parseToolResult(response) as { error: string };
          expect(response.result?.isError).toBe(true);
          expect(data.error).toContain('not found');
          expect(h.createSpy).not.toHaveBeenCalled();
          expect(conditionalWakeupManager.listWakeups(h.sessionId)).toHaveLength(0);
        } finally {
          h.restore();
        }
      });

      it('still creates a wakeup when the session stays live through the lookup (positive control)', async () => {
        const h = await startWakeupWithDeferredLookup();
        try {
          h.release();
          const response = await h.pending;
          expect(response.result?.isError).toBeUndefined();
          expect(conditionalWakeupManager.listWakeups(h.sessionId)).toHaveLength(1);
        } finally {
          h.restore();
        }
      });

      it('should return error when workerId targets a git-diff worker', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        });

        // Find the git-diff worker created by default (not PTY-backed)
        const gitDiffWorker = session.workers.find((w) => w.type === 'git-diff');
        expect(gitDiffWorker).toBeDefined();

        const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
          sessionId: session.id,
          workerId: gitDiffWorker!.id,
          intervalSeconds: 60,
          conditionScript: 'true',
          onTrueMessage: 'Condition met',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('cannot receive notifications');
        expect(data.error).toContain('requires an agent or embedded-agent worker');
      });
    });
  });

  // ===========================================================================
  // Interactive process tools (run_process, write_process_response, kill_process, list_processes)
  // ===========================================================================

  describe('interactive process tools', () => {
    async function createSessionWithWorker(): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: os.tmpdir(),
        agentId: 'claude-code',
      });
      const workerId = session.workers.find((w) => w.type === 'agent')!.id;
      return { sessionId: session.id, workerId };
    }

    afterEach(async () => {
      await conditionalWakeupManager.disposeAll();
      interactiveProcessManager.disposeAll();
    });

    describe('run_process', () => {
      it('should accept timeoutSeconds at its boundaries and reject values outside 5..3600', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        for (const timeoutSeconds of [5, 3600]) {
          const ok = await callTool(app, mcpSessionId, 'run_process', {
            command: 'echo hello',
            sessionId,
            workerId,
            timeoutSeconds,
          }, nextId++);
          expect(ok.result?.isError).toBeUndefined();
        }

        for (const timeoutSeconds of [4, 3601, 5.5]) {
          const bad = await callTool(app, mcpSessionId, 'run_process', {
            command: 'echo hello',
            sessionId,
            workerId,
            timeoutSeconds,
          }, nextId++);
          expect(bad.result?.isError).toBe(true);
        }
      });

      it('should start a process and return process details', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
        }, nextId++);

        const data = parseToolResult(response) as {
          processId: string;
          sessionId: string;
          workerId: string;
          command: string;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.processId).toBeDefined();
        expect(typeof data.processId).toBe('string');
        expect(data.sessionId).toBe(sessionId);
        expect(data.workerId).toBe(workerId);
        expect(data.command).toBe('echo hello');
      });

      // Issue #2333: run_process builds a CallerCommandContext and threads
      // it to InteractiveProcessManager.runProcess. callTool sends no bearer
      // token, so the caller kind comes from the target worker.
      it('threads a tokenless CallerCommandContext to InteractiveProcessManager.runProcess', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const config = {
          enabled: false,
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          network: { allowedDomains: [], deniedDomains: [] },
          bashRules: { deny: [], allow: [], ask: [] },
        };
        await remountMcpApp({ resolveEmbeddedAgentSandboxConfigFn: async () => config });
        const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

        await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
        }, nextId++);

        expect(runProcessSpy).toHaveBeenCalledTimes(1);
        const params = runProcessSpy.mock.calls[0]![0];
        expect(params.context).toEqual({
          callerKind: 'terminal-agent',
          callerVerified: false,
          originSessionId: sessionId,
          isDesignatedOrchestrator: false,
          sandboxConfig: { status: 'resolved', config },
          bashRules: config.bashRules,
          onSandboxRefusal: expect.any(Function),
        });
        runProcessSpy.mockRestore();
      });

      // Issue #2348 (Layer 2 PR B2) / #2353 (Layer 2 PR C): the handler reads/
      // populates two caller-kind-dependent fields on the CallerCommandContext
      // it builds -- `sandboxConfig` (embedded-agent caller: cached at worker
      // activation; terminal-agent caller: resolved per-call, from the SAME
      // resolver call as `bashRules`, since #2353) and `bashRules`
      // (terminal-agent caller, resolved per-call). The
      // embedded-agent-caller half of this pin lives in
      // `mcp-server-embedded-tool-policy.test.ts` instead of here: this
      // file's `SessionManager` uses `JsonSessionRepository` (see the
      // `set_orchestrator_session / clear_orchestrator_session` describe's
      // own header comment above), so `repository_orchestrator_sessions`'s
      // real FK to `sessions.id` can never be satisfied here -- an embedded
      // caller can never become its repository's designated Orchestrator in
      // THIS file's fixture, and `run_process` refuses every embedded
      // caller that is not one (#2324). The sibling file's `SessionManager`
      // is backed by `SqliteSessionRepository` specifically to satisfy that
      // FK (see its own header comment), so the designation half of this
      // split test is pinned there instead, next to the real designation.
      describe('CallerCommandContext sandboxConfig / bashRules split by caller kind', () => {
        it('terminal-agent caller -> bashRules is populated (even if empty) and sandboxConfig is resolved from the same call', async () => {
          const alice = await userRepository.upsertByOsUid(93480, 'alice-2348', '/home/alice-2348');
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;

          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async () => ({
              enabled: false,
              filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
              network: { allowedDomains: [], deniedDomains: [] },
              bashRules: { deny: [], allow: [], ask: [] },
            }),
          });

          const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');
          try {
            const response = await callTool(
              app,
              mcpSessionId,
              'run_process',
              { command: 'echo hi', sessionId: session.id, workerId },
              nextId++,
              { Authorization: `Bearer ${token}` },
            );
            expect(response.result?.isError).toBeUndefined();

            expect(runProcessSpy).toHaveBeenCalledTimes(1);
            const params = runProcessSpy.mock.calls[0]![0];
            expect(params.context.callerKind).toBe('terminal-agent');
            expect(params.context.sandboxConfig).toEqual({
              status: 'resolved',
              config: {
                enabled: false,
                filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
                network: { allowedDomains: [], deniedDomains: [] },
                bashRules: { deny: [], allow: [], ask: [] },
              },
            });
            expect(params.context.bashRules).toEqual({ deny: [], allow: [], ask: [] });
          } finally {
            runProcessSpy.mockRestore();
          }
        });

        // CodeRabbit (PR #2351): the settings.json resolution must always
        // use the caller's OWN session directory, never a `cwd` the caller
        // happens to pass for execution -- otherwise a deny rule that lives
        // only in the session's project silently drops out of this
        // resolution the moment a `cwd` override is given, even though the
        // command still runs as that same caller.
        it("resolves bashRules from the session's own locationPath, not an overridden cwd", async () => {
          const alice = await userRepository.upsertByOsUid(93483, 'alice-2348-cwd', '/home/alice-2348-cwd');
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;

          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          const seenProjectPaths: string[] = [];
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async ({ projectPath }) => {
              seenProjectPaths.push(projectPath);
              return {
                enabled: false,
                filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
                network: { allowedDomains: [], deniedDomains: [] },
                bashRules: { deny: [], allow: [], ask: [] },
              };
            },
          });

          await callTool(
            app,
            mcpSessionId,
            'run_process',
            // cwd deliberately differs from the session's own locationPath
            // (os.tmpdir()); the resolver must still be called with the
            // session's directory, not this override.
            { command: 'echo hi', sessionId: session.id, workerId, cwd: '/some/other/directory' },
            nextId++,
            { Authorization: `Bearer ${token}` },
          );

          expect(seenProjectPaths).toEqual([session.locationPath]);
        });
      });

      describe('a tokenless call resolves the target session settings (Issue #2415)', () => {
        const settings = (enabled: boolean) => ({
          enabled,
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          network: { allowedDomains: [], deniedDomains: [] },
          bashRules: { deny: ['echo DENIED_2415'], allow: [], ask: [] },
        });

        async function createTarget(uid: number) {
          const alice = await userRepository.upsertByOsUid(uid, `alice-${uid}`, `/home/alice-${uid}`);
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;
          return { userId: alice.id, sessionId: session.id, workerId };
        }

        /** Records the command handed to the spawn primitive and runs `true` in its place. */
        function recordSpawns(): string[] {
          const commands: string[] = [];
          interactiveProcessManager = new InteractiveProcessManager(
            () => {},
            () => {},
            undefined,
            (opts) => {
              commands.push(opts.command);
              return spawnAsUser({ ...opts, command: 'true' });
            },
            undefined,
            undefined,
            RUN_PROCESS_INLINE_WINDOW_MS,
          );
          return commands;
        }

        const run = async (args: Record<string, unknown>, headers?: Record<string, string>) =>
          parseToolResult(await callTool(app, mcpSessionId, 'run_process', args, nextId++, headers)) as {
            success?: boolean;
            error?: string;
          };

        // The settings file name is random per spawn.
        const withoutSettingsPath = (command: string) => command.replace(/--settings '[^']*'/, '--settings X');

        it('a tokenless call to a PTY agent worker is checked against the deny rule and gets the sandbox', async () => {
          const { sessionId, workerId } = await createTarget(93490);
          const commands = recordSpawns();
          await remountMcpApp({ resolveEmbeddedAgentSandboxConfigFn: async () => settings(true) });
          const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

          expect(await run({ command: 'echo DENIED_2415', sessionId, workerId })).toMatchObject({
            success: false,
            error: expect.stringContaining("Blocked by this agent's Bash permission rule"),
          });
          expect(runProcessSpy.mock.calls[0]![0].context.sandboxConfig).toMatchObject({
            status: 'resolved',
            config: { enabled: true },
          });
          expect(commands).toEqual([]);
        });

        it('a tokenless allowed command is spawned wrapped when the settings enable the sandbox', async () => {
          const { sessionId, workerId } = await createTarget(93491);
          const commands = recordSpawns();
          await remountMcpApp({ resolveEmbeddedAgentSandboxConfigFn: async () => settings(true) });

          expect((await run({ command: 'echo allowed', sessionId, workerId })).error).toBeUndefined();

          expect(commands).toHaveLength(1);
          expect(commands[0]).toContain(' --settings ');
          expect(commands[0]).toEndWith(" -c 'echo allowed'");
        });

        it('a tokenless allowed command is spawned unwrapped when the settings disable the sandbox', async () => {
          const { sessionId, workerId } = await createTarget(93492);
          const commands = recordSpawns();
          await remountMcpApp({ resolveEmbeddedAgentSandboxConfigFn: async () => settings(false) });

          expect((await run({ command: 'echo allowed', sessionId, workerId })).error).toBeUndefined();

          expect(commands).toEqual(['echo allowed']);
        });

        it('a tokenless and a token-bearing call to the same target get the same rules and the same wrap', async () => {
          const { userId, sessionId, workerId } = await createTarget(93493);
          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId, workerId, userId });
          const commands = recordSpawns();
          const resolverInputs: unknown[] = [];
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async (opts) => {
              resolverInputs.push(opts);
              return settings(true);
            },
          });
          const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

          await run({ command: 'echo allowed', sessionId, workerId });
          await run({ command: 'echo allowed', sessionId, workerId }, { Authorization: `Bearer ${token}` });

          const [tokenless, verified] = runProcessSpy.mock.calls.map((call) => call[0].context);
          expect([tokenless!.callerVerified, verified!.callerVerified]).toEqual([false, true]);
          expect(tokenless!.callerKind).toBe(verified!.callerKind);
          expect(tokenless!.bashRules).toEqual(verified!.bashRules);
          expect(tokenless!.sandboxConfig).toEqual(verified!.sandboxConfig);
          expect(resolverInputs[0]).toEqual(resolverInputs[1]);
          // Equality alone would hold for two calls that both resolved the wrong target.
          expect(resolverInputs[0]).toEqual({ username: 'alice-93493', projectPath: os.tmpdir(), sessionId });
          expect(commands).toHaveLength(2);
          expect(commands[0]).toContain(' --settings ');
          expect(withoutSettingsPath(commands[0]!)).toBe(withoutSettingsPath(commands[1]!));
        });

        it('a tokenless call is refused and nothing is spawned when the resolver throws', async () => {
          const { sessionId, workerId } = await createTarget(93494);
          const commands = recordSpawns();
          await remountMcpApp({
            resolveEmbeddedAgentSandboxConfigFn: async () => {
              throw new Error('simulated unreadable settings file');
            },
          });

          expect(await run({ command: 'echo allowed', sessionId, workerId })).toMatchObject({
            success: false,
            error: expect.stringContaining('Bash permission policy could not be resolved'),
          });
          expect(commands).toEqual([]);
        });

        it.each(['session', 'worker'])('a tokenless call naming a missing %s is refused, nothing spawned', async (missing) => {
          const target = await createTarget(93495);
          const commands = recordSpawns();
          await remountMcpApp({ resolveEmbeddedAgentSandboxConfigFn: async () => settings(false) });

          const response = await callTool(
            app,
            mcpSessionId,
            'run_process',
            {
              command: 'echo allowed',
              sessionId: missing === 'session' ? 'no-such-session' : target.sessionId,
              workerId: missing === 'worker' ? 'no-such-worker' : target.workerId,
            },
            nextId++,
          );

          expect(response.result?.isError).toBe(true);
          expect(response.result?.content[0]?.text).toContain('not found');
          expect(commands).toEqual([]);
        });
      });

      describe('Bash permission gate (Issue #2348)', () => {
        it('a terminal-agent caller with a planted deny rule gets the structured rejection response', async () => {
          const alice = await userRepository.upsertByOsUid(93481, 'alice-2348-deny', '/home/alice-2348-deny');
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;

          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async () => ({
              enabled: false,
              filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
              network: { allowedDomains: [], deniedDomains: [] },
              bashRules: { deny: ['rm -rf /tmp/x'], allow: [], ask: [] },
            }),
          });

          const response = await callTool(
            app,
            mcpSessionId,
            'run_process',
            { command: 'rm -rf /tmp/x', sessionId: session.id, workerId },
            nextId++,
            { Authorization: `Bearer ${token}` },
          );

          // Structured {success:false, error}, NOT an MCP-protocol-level
          // error (`errorResult`'s `isError: true`) -- a policy decision,
          // not a tool failure. The spawn-never-invoked assertion for this
          // gate lives at the unit layer
          // (caller-command-execution.test.ts's "Bash permission gate"
          // describe), which already proves `spawnAsUserImpl` is never
          // called on a block.
          expect(response.result?.isError).toBeUndefined();
          const data = parseToolResult(response) as { success: boolean; error: string };
          expect(data.success).toBe(false);
          expect(data.error).toContain('rm -rf /tmp/x');
          expect(data.error).toContain('deny');
        });

        it('the same caller with no matching rule succeeds normally', async () => {
          const alice = await userRepository.upsertByOsUid(93482, 'alice-2348-pass', '/home/alice-2348-pass');
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;

          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async () => ({
              enabled: false,
              filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
              network: { allowedDomains: [], deniedDomains: [] },
              bashRules: { deny: ['rm -rf /tmp/x'], allow: [], ask: [] },
            }),
          });

          const response = await callTool(
            app,
            mcpSessionId,
            'run_process',
            { command: 'echo totally-unrelated', sessionId: session.id, workerId },
            nextId++,
            { Authorization: `Bearer ${token}` },
          );

          expect(response.result?.isError).toBeUndefined();
          const data = parseToolResult(response) as { command: string };
          expect(data.command).toBe('echo totally-unrelated');
        });

        // An embedded caller's own deny/ask coverage (Issue #2368 Code
        // change B: `bashRules` is read from the caller's cached
        // `EmbeddedAgentSandboxResolution`, not from this file's
        // `resolveEmbeddedAgentSandboxConfigFn` seam, which only feeds the
        // terminal-agent branch above) lives in
        // `mcp-server-embedded-tool-policy.test.ts`'s
        // `describe('run_process')` -> "(f)" / "(g)" -- not duplicated here.

        // Issue #2370: the settings.json resolver itself throws (an
        // unreadable or unparseable settings file, an elevation failure,
        // etc.) -- distinct from the planted-deny-rule case above, where
        // the resolver succeeds and returns a rule set that matches. The
        // handler must refuse the call with the fixed, category-only
        // `BashPolicyUnresolvedError` message rather than letting the raw
        // thrown error reach the caller or propagate as an MCP-protocol
        // error.
        it('a terminal-agent caller whose settings resolution throws -> the structured refusal, not an MCP-protocol error', async () => {
          const alice = await userRepository.upsertByOsUid(93484, 'alice-2370-throws', '/home/alice-2370-throws');
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;

          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async () => {
              throw new Error('simulated unreadable settings file');
            },
          });

          const response = await callTool(
            app,
            mcpSessionId,
            'run_process',
            { command: 'echo hi', sessionId: session.id, workerId },
            nextId++,
            { Authorization: `Bearer ${token}` },
          );

          // Structured {success:false, error}, NOT an MCP-protocol-level
          // error -- same convention as the planted-deny-rule case above.
          expect(response.result?.isError).toBeUndefined();
          const data = parseToolResult(response) as { success: boolean; error: string };
          expect(data.success).toBe(false);
          expect(data.error).toContain("Bash permission policy could not be resolved");
          // The raw resolver failure reason must never reach the caller --
          // only the fixed, category-only message.
          expect(data.error).not.toContain('simulated unreadable settings file');
        });
      });

      // Measured reach, mutation "the terminal branch passes an overridden cwd as the project path":
      // - this describe: 'relative settings paths do not move with an overridden cwd'
      // - "CallerCommandContext sandboxConfig / bashRules split by caller kind": "resolves bashRules from
      //   the session's own locationPath, not an overridden cwd"
      describe('resolution from real settings files', () => {
        // The real resolver over memfs; only the OS-user lookup is faked.
        async function createCaller(uid: number, projectPath: string) {
          const alice = await userRepository.upsertByOsUid(uid, `alice-${uid}`, `/home/alice-${uid}`);
          const session = await sessionManager.createSession(
            { type: 'quick', locationPath: projectPath, agentId: 'claude-code' },
            { createdBy: alice.id },
          );
          const workerId = session.workers.find((w) => w.type === 'agent')!.id;
          const registry = new McpTokenRegistry();
          const token = registry.mint({ sessionId: session.id, workerId, userId: alice.id });
          return { session, workerId, registry, headers: { Authorization: `Bearer ${token}` } };
        }
        const resolveWithFakeLookup: NonNullable<McpDependencies['resolveEmbeddedAgentSandboxConfigFn']> = (opts) =>
          resolveEmbeddedAgentSandboxConfig({
            ...opts,
            lookupOsUserFn: async () => ({ uid: 1234, homeDir: '/home/settings-user' }),
            osSandbox: true,
          });

        it('an unparseable settings.local.json refuses the command, naming the file and the fix', async () => {
          // The command is really spawned, so the project path must also exist
          // outside memfs.
          const projectPath = os.tmpdir();
          vol.mkdirSync(`${projectPath}/.claude`, { recursive: true });
          const settingsPath = `${projectPath}/.claude/settings.local.json`;
          const { session, workerId, registry, headers } = await createCaller(93601, projectPath);
          await remountMcpApp({ mcpTokenRegistry: registry, resolveEmbeddedAgentSandboxConfigFn: resolveWithFakeLookup });
          const run = async () =>
            parseToolResult(
              await callTool(
                app,
                mcpSessionId,
                'run_process',
                { command: 'echo hi', sessionId: session.id, workerId },
                nextId++,
                headers,
              ),
            ) as { success?: boolean; error?: string };

          // Positive control: the same caller is allowed with a readable file.
          vol.writeFileSync(settingsPath, '{}');
          expect((await run()).error).toBeUndefined();

          vol.writeFileSync(settingsPath, '{ "permissions": ');
          const refused = await run();
          expect(refused.success).toBe(false);
          const { findings } = inspectClaudeSettingsLayer(
            '{ "permissions": ',
            { slashAnchorDir: projectPath, homeDir: '/home/settings-user', cwd: projectPath },
            { kind: 'project-local', filePath: settingsPath },
          );
          expect(refused.error).toBe(buildSandboxRefusalText(findings) ?? 'no blocking finding');
          expect(refused.error).toStartWith(`Refused: ${settingsPath} cannot be applied (`);
          expect(refused.error).toContain('Fix: ');
        });

        it('relative settings paths do not move with an overridden cwd', async () => {
          const projectPath = os.tmpdir();
          vol.mkdirSync(`${projectPath}/.claude`, { recursive: true });
          vol.writeFileSync(
            `${projectPath}/.claude/settings.json`,
            JSON.stringify({ sandbox: { filesystem: { denyWrite: ['./secret'] } } }),
          );
          const { session, workerId, registry, headers } = await createCaller(93602, projectPath);
          const resolved: string[][] = [];
          await remountMcpApp({
            mcpTokenRegistry: registry,
            resolveEmbeddedAgentSandboxConfigFn: async (opts) => {
              const config = await resolveWithFakeLookup(opts);
              resolved.push(config.filesystem.denyWrite);
              return config;
            },
          });

          await callTool(
            app,
            mcpSessionId,
            'run_process',
            { command: 'echo hi', sessionId: session.id, workerId, cwd: '/usr' },
            nextId++,
            headers,
          );

          expect(resolved).toHaveLength(1);
          expect(resolved[0]).toContain(`${projectPath}/secret`);
          expect(resolved[0]).not.toContain('/usr/secret');
        });
      });

      it('returns the output and exit code in the result for a command that finishes inside the window', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(parseToolResult(response)).toMatchObject({
          sessionId,
          workerId,
          command: 'echo hello',
          outputMode: 'pty',
          exited: true,
          exitCode: 0,
          timedOut: false,
          output: 'hello\n',
        });
      });

      it('reports exited: true with a "(no output)" placeholder when a finished command printed nothing', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'exit 3',
          sessionId,
          workerId,
        }, nextId++);

        expect(parseToolResult(response)).toMatchObject({
          exited: true,
          exitCode: 3,
          output: '(no output)',
        });
      });

      it('returns the output in the result in message mode too', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
          outputMode: 'message',
        }, nextId++);

        expect(parseToolResult(response)).toMatchObject({
          outputMode: 'message',
          exited: true,
          exitCode: 0,
          output: 'hello\n',
        });
      });

      it('reports exited: false with the wake-up class sentence for a command that outlives the window', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'sleep 60',
          sessionId,
          workerId,
        }, nextId++);

        const data = parseToolResult(response) as Record<string, unknown>;
        expect(data.processId).toBeString();
        expect(data.exited).toBe(false);
        expect(data).not.toHaveProperty('output');
        expect(data).not.toHaveProperty('exitCode');
        expect(data.note).toBe(`Still running: ${PROCESS_WAKES_ITSELF}`);
      });

      it('reports exited: false without an elapsed-time claim when output passes the hold cap inside the window', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const started = Date.now();
        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: "head -c 70000 /dev/zero | tr '\\0' a; sleep 60",
          sessionId,
          workerId,
        }, nextId++);

        const data = parseToolResult(response) as Record<string, unknown>;
        expect(data.exited).toBe(false);
        expect(data).not.toHaveProperty('output');
        expect(data.note).toBe(`Still running: ${PROCESS_WAKES_ITSELF}`);
        expect(String(data.note)).not.toMatch(/\d+(\.\d+)? s\b/);
        // The cap ended the hold well before the 1.5 s window elapsed.
        expect(Date.now() - started).toBeLessThan(RUN_PROCESS_INLINE_WINDOW_MS);
      });

      it('reports removed: true and promises no wake-up when the process is killed while run_process is waiting', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const pending = callTool(app, mcpSessionId, 'run_process', {
          command: 'sleep 60',
          sessionId,
          workerId,
        }, nextId++);
        const deadline = Date.now() + 1000;
        while (interactiveProcessManager.listProcesses(sessionId).length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const [running] = interactiveProcessManager.listProcesses(sessionId);
        expect(running).toBeDefined();
        const killed = await callTool(app, mcpSessionId, 'kill_process', { processId: running.id }, nextId++);
        expect(killed.result?.isError).toBeUndefined();

        const data = parseToolResult(await pending) as Record<string, unknown>;
        expect(data).toMatchObject({ processId: running.id, exited: false, removed: true });
        expect(String(data.note)).toContain('nothing further will arrive');
        expect(String(data.note)).not.toContain('reports back on its own');
      });

      it('should pass cwd to the spawned process when provided', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const tmpDir = await import('os').then((os) => os.tmpdir());

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'pwd',
          sessionId,
          workerId,
          cwd: tmpDir,
        }, nextId++);

        const data = parseToolResult(response) as {
          processId: string;
          command: string;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.processId).toBeDefined();
        expect(data.command).toBe('pwd');
      });

      it("defaults cwd to the calling session's locationPath when omitted", async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const session = sessionManager.getSession(sessionId)!;
        const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'git worktree list',
          sessionId,
          workerId,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(runProcessSpy).toHaveBeenCalledTimes(1);
        expect(runProcessSpy.mock.calls[0][0].cwd).toBe(session.locationPath);
        runProcessSpy.mockRestore();
      });

      it('lets an explicit cwd win over the session locationPath', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const override = os.homedir();
        const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'pwd',
          sessionId,
          workerId,
          cwd: override,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(runProcessSpy.mock.calls[0][0].cwd).toBe(override);
        runProcessSpy.mockRestore();
      });

      it('passes a multi-line quoted command to runProcess byte-identical', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();
        const command = "MAIN_DIR=$(git worktree list | head -1 | awk '{print $1}')\necho \"$MAIN_DIR\"";
        const runProcessSpy = jest.spyOn(interactiveProcessManager, 'runProcess');

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command,
          sessionId,
          workerId,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        expect(runProcessSpy.mock.calls[0][0].command).toBe(command);
        runProcessSpy.mockRestore();
      });

      it('should return error for non-existent session', async () => {
        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId: 'non-existent-session',
          workerId: 'some-worker',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Session non-existent-session not found');
      });

      it('should return error for non-existent worker', async () => {
        const { sessionId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId: 'non-existent-worker',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Worker non-existent-worker not found');
      });

      it('should default outputMode to "pty" when omitted', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
        }, nextId++);

        const data = parseToolResult(response) as { outputMode: string };

        expect(response.result?.isError).toBeUndefined();
        expect(data.outputMode).toBe('pty');
      });

      it('should accept and propagate outputMode "pty"', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
          outputMode: 'pty',
        }, nextId++);

        const data = parseToolResult(response) as { outputMode: string };

        expect(response.result?.isError).toBeUndefined();
        expect(data.outputMode).toBe('pty');
      });

      it('should accept and propagate outputMode "message"', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
          outputMode: 'message',
        }, nextId++);

        const data = parseToolResult(response) as { outputMode: string };

        expect(response.result?.isError).toBeUndefined();
        expect(data.outputMode).toBe('message');
      });

      it('should reject invalid outputMode values via zod enum validation', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId,
          workerId,
          outputMode: 'invalid-mode',
        }, nextId++);

        // MCP returns either a JSON-RPC error or an isError result with a
        // schema violation message. Either path signals failure.
        if (response.error) {
          expect(response.error).toBeDefined();
        } else {
          expect(response.result?.isError).toBe(true);
        }
      });

      // -----------------------------------------------------------------------
      // Issue #879: authentication / elevation
      // -----------------------------------------------------------------------
      //
      // run_process must resolve the session's `createdBy` (a users.id UUID)
      // to its OS `username` via `userRepository.findById` and pass that
      // through to `interactiveProcessManager.runProcess` as `requestUser`.
      // Mirrors the resolution pattern already covered for
      // `delegate_to_worktree` (Issue #844 / #876 blocks above), this time
      // capturing the argument via a `jest.spyOn` of the manager's
      // `runProcess` method.
      describe('authentication / elevation', () => {
        async function createSessionWithWorkerForUser(
          createdBy: string | undefined,
        ): Promise<{ sessionId: string; workerId: string }> {
          const session = await sessionManager.createSession(
            {
              type: 'quick',
              locationPath: os.tmpdir(),
              agentId: 'claude-code',
            },
            createdBy === undefined ? undefined : { createdBy },
          );
          return {
            sessionId: session.id,
            workerId: session.workers.find((w) => w.type === 'agent')!.id,
          };
        }

        it('plumbs resolved OS username when session createdBy resolves to a registered user', async () => {
          const alice = await userRepository.upsertByOsUid(9101, 'alice', '/home/alice');
          const { sessionId, workerId } = await createSessionWithWorkerForUser(alice.id);

          const runProcessSpy = jest.spyOn(
            interactiveProcessManager,
            'runProcess',
          );

          const response = await callTool(app, mcpSessionId, 'run_process', {
            command: 'echo hi',
            sessionId,
            workerId,
          }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          expect(runProcessSpy).toHaveBeenCalledTimes(1);
          const params = runProcessSpy.mock.calls[0][0];
          expect(params.requestUser).toBe('alice');

          runProcessSpy.mockRestore();
        });

        it('passes null requestUser when session has no createdBy (legacy)', async () => {
          const { sessionId, workerId } =
            await createSessionWithWorkerForUser(undefined);

          const runProcessSpy = jest.spyOn(
            interactiveProcessManager,
            'runProcess',
          );

          const response = await callTool(app, mcpSessionId, 'run_process', {
            command: 'echo hi',
            sessionId,
            workerId,
          }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          expect(runProcessSpy).toHaveBeenCalledTimes(1);
          const params = runProcessSpy.mock.calls[0][0];
          expect(params.requestUser).toBeNull();

          runProcessSpy.mockRestore();
        });

        it('passes null requestUser when session createdBy UUID does not resolve to a user', async () => {
          // Orphan / pre-multi-user createdBy that does not match any
          // userRepository entry. The MCP path must log a warning and fall
          // back to null rather than aborting the spawn.
          const { sessionId, workerId } = await createSessionWithWorkerForUser(
            'orphan-uuid-not-in-users-table',
          );

          const runProcessSpy = jest.spyOn(
            interactiveProcessManager,
            'runProcess',
          );

          const response = await callTool(app, mcpSessionId, 'run_process', {
            command: 'echo hi',
            sessionId,
            workerId,
          }, nextId++);

          expect(response.result?.isError).toBeUndefined();
          expect(runProcessSpy).toHaveBeenCalledTimes(1);
          const params = runProcessSpy.mock.calls[0][0];
          expect(params.requestUser).toBeNull();

          runProcessSpy.mockRestore();
        });
      });

      it('should return error when workerId targets a git-diff worker', async () => {
        const session = await sessionManager.createSession({
          type: 'quick',
          locationPath: os.tmpdir(),
          agentId: 'claude-code',
        });

        // Find the git-diff worker created by default (not PTY-backed)
        const gitDiffWorker = session.workers.find((w) => w.type === 'git-diff');
        expect(gitDiffWorker).toBeDefined();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId: session.id,
          workerId: gitDiffWorker!.id,
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('cannot receive notifications');
        expect(data.error).toContain('requires an agent or embedded-agent worker');
      });

      it('should start a process when workerId targets an embedded-agent worker (Issue #1574: notification-target parity)', async () => {
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: os.tmpdir(), agentId: 'claude-code' },
          { createdBy: 'test-user-id' },
        );
        const embeddedWorker = await sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
        });
        expect(embeddedWorker).toBeDefined();

        const response = await callTool(app, mcpSessionId, 'run_process', {
          command: 'echo hello',
          sessionId: session.id,
          workerId: embeddedWorker!.id,
        }, nextId++);

        expect(response.result?.isError).toBeUndefined();
        const data = parseToolResult(response) as { processId: string };
        expect(data.processId).toBeDefined();
      });
    });

    describe('list_processes', () => {
      it('should return empty array when no processes exist', async () => {
        const response = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++);
        const data = parseToolResult(response) as { processes: unknown[] };

        expect(response.result?.isError).toBeUndefined();
        expect(data.processes).toEqual([]);
      });

      it('should list running processes', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        await callTool(app, mcpSessionId, 'run_process', {
          command: 'sleep 60',
          sessionId,
          workerId,
        }, nextId++);

        const response = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++);
        const data = parseToolResult(response) as {
          processes: Array<{ sessionId: string; command: string }>;
        };

        expect(response.result?.isError).toBeUndefined();
        expect(data.processes).toHaveLength(1);
        expect(data.processes[0].command).toBe('sleep 60');
      });
    });

    describe('kill_process', () => {
      it('should kill a running process', async () => {
        const { sessionId, workerId } = await createSessionWithWorker();

        const createResponse = await callTool(app, mcpSessionId, 'run_process', {
          command: 'sleep 60',
          sessionId,
          workerId,
        }, nextId++);
        const created = parseToolResult(createResponse) as { processId: string };

        const killResponse = await callTool(app, mcpSessionId, 'kill_process', {
          processId: created.processId,
        }, nextId++);
        const data = parseToolResult(killResponse) as { killed: boolean };

        expect(killResponse.result?.isError).toBeUndefined();
        expect(data.killed).toBe(true);

        // Verify it no longer appears in list as running
        const listResponse = await callTool(app, mcpSessionId, 'list_processes', {}, nextId++);
        const listData = parseToolResult(listResponse) as { processes: unknown[] };
        expect(listData.processes).toHaveLength(0);
      });

      it('should return error for non-existent process', async () => {
        const response = await callTool(app, mcpSessionId, 'kill_process', {
          processId: 'non-existent-process-id',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Process not found');
      });
    });

    describe('write_process_response', () => {
      it('should return error for non-existent process', async () => {
        const response = await callTool(app, mcpSessionId, 'write_process_response', {
          processId: 'non-existent-process-id',
          content: 'hello',
        }, nextId++);

        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('Process not found');
      });
    });
  });

  // ===========================================================================
  // MCP protocol validation
  // ===========================================================================

  describe('MCP protocol validation', () => {
    it('should return error when delegate_to_worktree is called without repositoryId', async () => {
      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        // repositoryId is missing
        prompt: 'Do something',
      }, nextId++);

      // The MCP SDK validates parameters via zod schema and returns a JSON-RPC error
      // when required parameters are missing
      if (response.error) {
        // JSON-RPC level error
        expect(response.error).toBeDefined();
      } else {
        // Or the tool handler catches it and returns isError
        expect(response.result?.isError).toBe(true);
      }
    });

    it('should return error when get_session_status is called without sessionId', async () => {
      const response = await callTool(app, mcpSessionId, 'get_session_status', {
        // sessionId is missing
      }, nextId++);

      // The MCP SDK validates parameters via zod schema
      if (response.error) {
        expect(response.error).toBeDefined();
      } else {
        expect(response.result?.isError).toBe(true);
      }
    });
  });

  // ===========================================================================
  // restart_all_agents
  // ===========================================================================

  describe('restart_all_agents', () => {
    it('should restart all agent workers and return summary', async () => {
      // Create a session with an agent worker
      await sessionManager.createSession({
        type: 'quick',
        locationPath: TEST_REPO_PATH,
        agentId: 'claude-code',
      });

      const response = await callTool(app, mcpSessionId, 'restart_all_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        restarted: number;
        failed: number;
        skipped: number;
        results: unknown[];
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.restarted).toBe(1);
      expect(data.failed).toBe(0);
      expect(data.skipped).toBe(0);
      expect(data.results).toHaveLength(1);
    });

    it('should return empty results when no sessions exist', async () => {
      const response = await callTool(app, mcpSessionId, 'restart_all_agents', {}, nextId++);
      const data = parseToolResult(response) as {
        restarted: number;
        failed: number;
        skipped: number;
        results: unknown[];
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.restarted).toBe(0);
      expect(data.failed).toBe(0);
      expect(data.skipped).toBe(0);
      expect(data.results).toHaveLength(0);
    });

    it('refuses a tokenless call in multi-user mode with no verified caller identity', async () => {
      const originalAuthMode = serverConfig.AUTH_MODE;
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
      try {
        const response = await callTool(app, mcpSessionId, 'restart_all_agents', {}, nextId++);
        const data = parseToolResult(response) as { error: string };

        expect(response.result?.isError).toBe(true);
        expect(data.error).toContain('requires a verified caller identity');
      } finally {
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
      }
    });

    it('scopes the restart to the presented caller token even outside multi-user mode', async () => {
      const owner = await userRepository.upsertByOsUid(9401, 'dave', '/home/dave');

      const session = await sessionManager.createSession(
        {
          type: 'quick',
          locationPath: TEST_REPO_PATH,
          agentId: 'claude-code',
        },
        { createdBy: owner.id },
      );

      const registry = new McpTokenRegistry();
      const token = registry.mint({
        sessionId: 'caller-session',
        workerId: 'caller-worker',
        userId: owner.id,
      });
      await remountMcpApp({ mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'restart_all_agents', {}, nextId++, {
        Authorization: `Bearer ${token}`,
      });
      const data = parseToolResult(response) as {
        restarted: number;
        failed: number;
        skipped: number;
        results: Array<{ sessionId: string }>;
      };

      expect(response.result?.isError).toBeUndefined();
      expect(data.restarted).toBe(1);
      expect(data.results.some((r) => r.sessionId === session.id)).toBe(true);
    });
  });

  // ===========================================================================
  // set_agent_parameters: registration in this createMcpApp wiring
  // (agent-surface.md Phase 3)
  //
  // Full behavior coverage (the own-worker guard, the tokenless refusal,
  // Ruling 4 at the wire) lives in the dedicated
  // __tests__/set-agent-parameters.test.ts, mirroring the artifact and
  // bookmark tools' own splits. Here: a wiring check, and the refusal for a
  // worker that is not an embedded agent.
  // ===========================================================================

  describe('set_agent_parameters: registration (mcp-server.ts wiring)', () => {
    it('is registered by createMcpApp with the five documented parameters', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      expect(listRes.status).toBe(200);

      const listBody = (await listRes.json()) as {
        result?: {
          tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
        };
      };
      const tool = listBody.result?.tools?.find((t) => t.name === 'set_agent_parameters');

      expect(tool).toBeDefined();
      expect(Object.keys(tool?.inputSchema?.properties ?? {}).sort()).toEqual([
        'contextWindowTokens',
        'model',
        'reasoningEffort',
        'sessionId',
        'workerId',
      ]);
    });
  });

  describe('set_agent_parameters: refusal for a non-embedded worker', () => {
    /** Call the tool as `type`'s own worker, with a verified identity for it. */
    async function refusalFor(type: 'agent' | 'terminal' | 'git-diff'): Promise<string> {
      const owner = await userRepository.upsertByOsUid(9005, 'plain-owner', '/home/plain-owner');
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: TEST_REPO_PATH, agentId: 'claude-code-builtin' },
        { createdBy: owner.id },
      );
      const worker =
        type === 'terminal'
          ? (await sessionManager.createWorker(session.id, { type }))!
          : session.workers.find((w) => w.type === type)!;
      const registry = new McpTokenRegistry();
      const token = registry.mint({ sessionId: session.id, workerId: worker.id, userId: owner.id });
      await remountMcpApp({ mcpTokenRegistry: registry });

      const response = await callTool(
        app,
        mcpSessionId,
        'set_agent_parameters',
        { sessionId: session.id, workerId: worker.id, reasoningEffort: 'high' },
        nextId++,
        { Authorization: `Bearer ${token}` },
      );

      expect(response.result?.isError).toBe(true);
      return (parseToolResult(response) as { error: string }).error;
    }

    it('points a terminal agent worker at its stored model setting', async () => {
      const error = await refusalFor('agent');

      expect(error).toContain('terminal agents have no runtime parameter path');
      expect(error).toContain('PATCH /api/sessions/:sessionId/workers/:workerId');
      expect(error).toContain('applies the next time the worker starts');
    });

    it.each(['terminal', 'git-diff'] as const)(
      'refuses a %s worker without pointing at a model setting it does not have',
      async (type) => {
        const error = await refusalFor(type);

        expect(error).toContain(`is a ${type} worker: only embedded-agent and terminal agent workers`);
        expect(error).not.toContain('PATCH');
        expect(error).not.toContain('Model...');
      },
    );
  });

  // ===========================================================================
  // delete_html_artifact: registration in this createMcpApp wiring (Issue #1371)
  //
  // Full behavior coverage (ownership resolution, authz, delete semantics)
  // lives in the dedicated __tests__/delete-html-artifact.test.ts, mirroring
  // create-html-artifact.test.ts's own split. This is only a wiring check:
  // the tool the artifactRepository-consuming block above requires is
  // actually registered by createMcpApp and exposes the expected params.
  // ===========================================================================

  describe('update_html_artifact: registration (mcp-server.ts wiring)', () => {
    it('is registered by createMcpApp with artifactId, content, title and sessionId parameters, and delete_html_artifact points at it', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            description?: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const updateTool = listBody.result?.tools?.find((t) => t.name === 'update_html_artifact');

      expect(updateTool).toBeDefined();
      for (const param of ['artifactId', 'content', 'title', 'sessionId']) {
        expect(updateTool?.inputSchema?.properties?.[param]).toBeDefined();
      }
      // The title param's description states the keep-the-stored-title rule (omitted, or empty once sanitized).
      expect(JSON.stringify(updateTool?.inputSchema?.properties?.title)).toContain('whitespace only');
      // The delete tool no longer claims an in-place update is unavailable.
      const deleteTool = listBody.result?.tools?.find((t) => t.name === 'delete_html_artifact');
      expect(deleteTool?.description).toContain('update_html_artifact');
      expect(deleteTool?.description).not.toContain('not available');
    });
  });

  describe('delete_html_artifact: registration (mcp-server.ts wiring)', () => {
    it('is registered by createMcpApp with artifactId and sessionId parameters', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      expect(listRes.status).toBe(200);

      const listBody = (await listRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const deleteTool = listBody.result?.tools?.find((t) => t.name === 'delete_html_artifact');

      expect(deleteTool).toBeDefined();
      expect(deleteTool?.inputSchema?.properties?.artifactId).toBeDefined();
      expect(deleteTool?.inputSchema?.properties?.sessionId).toBeDefined();
    });
  });

  // ===========================================================================
  // create_bookmark / delete_bookmark: realtime refresh broadcast wiring
  // (mcp-server.ts wiring, this createMcpApp instance)
  //
  // Full behavior coverage (validation, ownership resolution, authz) lives
  // in the dedicated __tests__/create-bookmark.test.ts and
  // delete-bookmark.test.ts, mirroring the artifact tools' own split above.
  // This block exists so a change to mcp-server.ts's broadcastToApp call
  // sites is caught by THIS file too (its own sibling-test coverage), not
  // only by the dedicated per-tool files -- bookmarks are DB-only (no disk
  // writes), so they exercise cleanly against this file's memfs-based
  // AGENT_CONSOLE_HOME without needing the real-disk override the artifact
  // tools require.
  // ===========================================================================

  describe('create_bookmark / delete_bookmark: broadcast wiring (mcp-server.ts)', () => {
    it('create_bookmark emits exactly one bookmark-created trigger after a successful create', async () => {
      const owner = await userRepository.upsertByOsUid(9001, 'bookmark-broadcast-owner', '/home/bookmark-broadcast-owner');
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path' },
        { createdBy: owner.id },
      );

      const mockBroadcastToApp = mock(() => {});
      await remountMcpApp({ broadcastToApp: mockBroadcastToApp });

      const response = await callTool(
        app,
        mcpSessionId,
        'create_bookmark',
        { url: 'https://example.com', sessionId: session.id },
        nextId++,
      );
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as Record<string, unknown>;

      expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'bookmark-created', sessionId: session.id, bookmarkId: data.id as string });
      expect(Object.keys(data).sort()).toEqual(['createdAt', 'id', 'origin', 'title', 'url']);
    });

    it('delete_bookmark emits exactly one bookmark-deleted trigger after a successful delete', async () => {
      const owner = await userRepository.upsertByOsUid(9002, 'bookmark-broadcast-owner-2', '/home/bookmark-broadcast-owner-2');
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path' },
        { createdBy: owner.id },
      );
      const created = await bookmarkRepository.create({
        id: 'bookmark-broadcast-wiring-1',
        userId: owner.id,
        url: 'https://example.com',
        title: null,
        sourceSessionId: session.id,
        origin: 'agent',
      });

      const mockBroadcastToApp = mock(() => {});
      await remountMcpApp({ broadcastToApp: mockBroadcastToApp });

      const response = await callTool(
        app,
        mcpSessionId,
        'delete_bookmark',
        { bookmarkId: created.id, sessionId: session.id },
        nextId++,
      );
      expect(response.result?.isError).toBeUndefined();

      expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'bookmark-deleted', sessionId: session.id, bookmarkId: created.id });
    });
  });

  // ===========================================================================
  // create_html_artifact / delete_html_artifact: realtime refresh broadcast
  // wiring (mcp-server.ts wiring, this createMcpApp instance)
  //
  // Full behavior coverage (validation, ownership resolution, authz) lives
  // in the dedicated __tests__/create-html-artifact.test.ts and
  // delete-html-artifact.test.ts, mirroring the bookmark tools' own split
  // above. This block exists so a change to mcp-server.ts's broadcastToApp
  // call sites is caught by THIS file too (its own sibling-test coverage),
  // not only by the dedicated per-tool files -- unlike bookmarks, artifacts
  // write real bytes to disk via `SqliteArtifactRepository` (`Bun.write` /
  // `Bun.file`, see `lib/artifact-storage.ts`'s header comment), which
  // bypasses this file's process-wide memfs mock. This block therefore
  // scopes `AGENT_CONSOLE_HOME` to a real `os.tmpdir()`-based directory for
  // its own tests only, mirroring `create-html-artifact.test.ts`'s own
  // save/restore pattern, and restores it afterward so no other test in
  // this file is affected.
  // ===========================================================================

  describe('create_html_artifact / delete_html_artifact: broadcast wiring (mcp-server.ts)', () => {
    let savedAgentConsoleHome: string | undefined;
    let realConfigDir: string | undefined;

    beforeEach(() => {
      savedAgentConsoleHome = process.env.AGENT_CONSOLE_HOME;
      realConfigDir = path.join(os.tmpdir(), `agent-console-mcp-server-artifact-broadcast-test-${crypto.randomUUID()}`);
      process.env.AGENT_CONSOLE_HOME = realConfigDir;
      // The data root must exist before any session-data writer runs: the
      // trusted-root walker verifies it and never creates it (production
      // creates it at boot; session-data-path.md section 2). The walker goes
      // through `fs/promises`, which this file's outer `setupMemfs` has
      // routed to the memfs volume -- so the root is seeded there.
      vol.mkdirSync(realConfigDir, { recursive: true });
    });

    afterEach(() => {
      if (realConfigDir) {
        Bun.spawnSync(['rm', '-rf', realConfigDir]);
        realConfigDir = undefined;
      }
      if (savedAgentConsoleHome !== undefined) {
        process.env.AGENT_CONSOLE_HOME = savedAgentConsoleHome;
      } else {
        delete process.env.AGENT_CONSOLE_HOME;
      }
    });

    it('create_html_artifact emits exactly one artifact-created trigger after a successful create', async () => {
      const owner = await userRepository.upsertByOsUid(9003, 'artifact-broadcast-owner', '/home/artifact-broadcast-owner');
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path' },
        { createdBy: owner.id },
      );

      const mockBroadcastToApp = mock(() => {});
      await remountMcpApp({ broadcastToApp: mockBroadcastToApp });

      const response = await callTool(
        app,
        mcpSessionId,
        'create_html_artifact',
        { content: '<p>x</p>', sessionId: session.id },
        nextId++,
      );
      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { artifactId: string };

      expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'artifact-created', sessionId: session.id, artifactId: data.artifactId });
    });

    it('delete_html_artifact emits exactly one artifact-deleted trigger after a successful delete', async () => {
      const owner = await userRepository.upsertByOsUid(9004, 'artifact-broadcast-owner-2', '/home/artifact-broadcast-owner-2');
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path' },
        { createdBy: owner.id },
      );
      const created = await artifactRepository.create({
        id: 'artifact-broadcast-wiring-1',
        userId: owner.id,
        title: 'Broadcast wiring test',
        content: '<p>x</p>',
        sourceSessionId: session.id,
      });

      const mockBroadcastToApp = mock(() => {});
      await remountMcpApp({ broadcastToApp: mockBroadcastToApp });

      const response = await callTool(
        app,
        mcpSessionId,
        'delete_html_artifact',
        { artifactId: created.id, sessionId: session.id },
        nextId++,
      );
      expect(response.result?.isError).toBeUndefined();

      expect(mockBroadcastToApp).toHaveBeenCalledTimes(1);
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'artifact-deleted', sessionId: session.id, artifactId: created.id });
    });
  });

  // ===========================================================================
  // set_mcp_server_permission: registration (mcp-server.ts wiring, the
  // quick-session MCP permission scope work)
  //
  // Full behavior coverage (persistence under the path-keyed scope, the
  // embedded-caller refusal, {all:true} semantics, etc.) lives in the
  // dedicated __tests__/set-mcp-server-permission.test.ts, mirroring
  // delete-html-artifact.test.ts's own split above. This is a narrower,
  // registered-tool-level check: the handler this `createMcpApp` wiring
  // registers no longer refuses a quick-session target before it ever
  // reaches worker/decision resolution -- the branch this file's own diff
  // removed. `all: true` against a never-activated embedded-agent worker
  // (no discovered servers yet) resolves to zero decisions, so this test
  // deliberately never reaches `mcpServerPermissionRepository`, which this
  // file's harness does not wire (unlike the sibling test file's dedicated
  // `SqliteMcpServerPermissionRepository` setup).
  // ===========================================================================

  describe('set_mcp_server_permission: registration (mcp-server.ts wiring)', () => {
    it('no longer refuses a quick-session target with the removed "quick sessions are not yet supported" error', async () => {
      const owner = await userRepository.upsertByOsUid(9200, 'quick-mcp-permission-owner', '/home/quick-mcp-permission-owner');
      const quickSession = await sessionManager.createSession(
        { type: 'quick', locationPath: TEST_REPO_PATH, agentId: 'claude-code' },
        { createdBy: owner.id },
      );
      const callerWorkerId = firstAgentWorkerId(quickSession);

      const embeddedWorker = await sessionManager.createWorker(quickSession.id, {
        type: 'embedded-agent',
        embeddedAgentId: TEST_EMBEDDED_AGENT_DEF.id,
      });
      expect(embeddedWorker).toBeDefined();

      const registry = new McpTokenRegistry();
      const token = registry.mint({
        sessionId: quickSession.id,
        workerId: callerWorkerId,
        userId: owner.id,
      });
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callTool(
        app,
        mcpSessionId,
        'set_mcp_server_permission',
        { sessionId: quickSession.id, workerId: embeddedWorker!.id, all: true },
        nextId++,
        { Authorization: `Bearer ${token}` },
      );

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string; workerId: string };
      expect(data.sessionId).toBe(quickSession.id);
      expect(data.workerId).toBe(embeddedWorker!.id);
    });
  });

  // ===========================================================================
  // MCP caller identity wiring (docs/design/embedded-agent-worker.md phase 1)
  // ===========================================================================

  describe('MCP caller identity wiring (docs/design/embedded-agent-worker.md phase 1)', () => {
    const OWNER_ID = 'owner-uuid';

    /** Create a quick session with a known createdBy; returns session + agent worker id. */
    async function createSessionForOwner(
      createdBy: string,
    ): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/dir', agentId: 'claude-code' },
        { createdBy },
      );
      return {
        sessionId: session.id,
        workerId: session.workers.find((w) => w.type === 'agent')!.id,
      };
    }

    const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

    it('enforce + no token rejects create_conditional_wakeup (Issue #1269: rejected at the transport gate, before the tool -- and its checkCallerOwnsSession call -- is ever reached)', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
      expect(response.error).toContain('AGENT_CONSOLE_MCP_AUTH=enforce');
    });

    it('enforce + valid matching token succeeds', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      const registry = new McpTokenRegistry();
      const token = registry.mint({ sessionId, workerId, userId: OWNER_ID });
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++, bearer(token));
      const data = parseToolResult(response) as { wakeupId?: string };

      expect(response.result?.isError).toBeUndefined();
      expect(data.wakeupId).toBeDefined();
    });

    it('enforce + unknown token rejects (unverified token is tokenless, rejected at the transport gate)', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++, bearer('unknown-token-not-in-registry'));

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('off + mismatched token rejects (presented-but-mismatched is always an error)', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      const registry = new McpTokenRegistry();
      const token = registry.mint({ sessionId, workerId, userId: 'someone-else' });
      await remountMcpApp({ mcpAuthMode: 'off', mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++, bearer(token));
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('identity mismatch');
    });

    it('warn + mismatched token rejects', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      const registry = new McpTokenRegistry();
      const token = registry.mint({ sessionId, workerId, userId: 'someone-else' });
      await remountMcpApp({ mcpAuthMode: 'warn', mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++, bearer(token));
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('identity mismatch');
    });

    it('warn + no token succeeds (single-user compatibility guarantee)', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      await remountMcpApp({ mcpAuthMode: 'warn', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callTool(app, mcpSessionId, 'create_conditional_wakeup', {
        sessionId,
        workerId,
        intervalSeconds: 60,
        conditionScript: 'true',
        onTrueMessage: 'x',
      }, nextId++);
      const data = parseToolResult(response) as { wakeupId?: string };

      expect(response.result?.isError).toBeUndefined();
      expect(data.wakeupId).toBeDefined();
    });

    it('run_process: enforce + no token rejects (at the transport gate)', async () => {
      const { sessionId, workerId } = await createSessionForOwner(OWNER_ID);
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'run_process', {
        command: 'echo hi',
        sessionId,
        workerId,
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('remove_worktree: enforce + no token rejects (at the transport gate)', async () => {
      await registerTestRepo();
      const session = await sessionManager.createSession(
        {
          type: 'worktree',
          locationPath: '/test/repo/worktrees/wt-auth',
          repositoryId: 'repo-1',
          worktreeId: 'wt-auth',
          agentId: 'claude-code',
        },
        { createdBy: OWNER_ID },
      );
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'remove_worktree', {
        sessionId: session.id,
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('send_session_message: enforce + no token rejects (at the transport gate)', async () => {
      const target = await createSessionForOwner(OWNER_ID);
      const sender = await createSessionForOwner(OWNER_ID);
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.sessionId,
        content: 'hello',
        fromSessionId: sender.sessionId,
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('send_session_message: mismatched token rejects (fromSessionId owned by another user)', async () => {
      const target = await createSessionForOwner(OWNER_ID);
      const sender = await createSessionForOwner('owner-a');
      const registry = new McpTokenRegistry();
      const token = registry.mint({
        sessionId: sender.sessionId,
        workerId: sender.workerId,
        userId: 'someone-else',
      });
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'send_session_message', {
        toSessionId: target.sessionId,
        content: 'hello',
        fromSessionId: sender.sessionId,
      }, nextId++, bearer(token));
      const data = parseToolResult(response) as { error: string };

      expect(response.result?.isError).toBe(true);
      expect(data.error).toContain('identity mismatch');
    });

    it('delegate_to_worktree: enforce + no token without parentSessionId rejects (at the transport gate)', async () => {
      await registerTestRepo();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'repo-1',
        prompt: 'Do something',
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('delegate_to_worktree: enforce + matching token + parentSessionId proceeds past auth', async () => {
      const parent = await createSessionForOwner(OWNER_ID);
      await registerTestRepo();
      const registry = new McpTokenRegistry();
      const token = registry.mint({
        sessionId: parent.sessionId,
        workerId: parent.workerId,
        userId: OWNER_ID,
      });
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
        repositoryId: 'repo-1',
        prompt: 'Do something',
        parentSessionId: parent.sessionId,
        parentWorkerId: parent.workerId,
      }, nextId++, bearer(token));
      const data = parseToolResult(response) as { error?: string };

      // The call may still fail downstream (the full delegate environment is
      // not set up here), but it must NOT fail at the auth gate.
      expect(data.error ?? '').not.toContain('MCP authentication required');
      expect(data.error ?? '').not.toContain('identity mismatch');
    });
  });

  // ===========================================================================
  // Transport-level MCP authN gate (Issue #1269)
  //
  // Ruling 1: one middleware in front of `mcpApp`, applied to EVERY /mcp
  // request before any tool dispatch. Unlike the "MCP caller identity
  // wiring" tests above (which exercise the 5 tools that already called
  // `checkCallerOwnsSession` pre-#1269), these tests specifically exercise
  // tools that were structurally UNREACHABLE by any auth mechanism before
  // this gate existed -- `list_sessions` (read) and `close_session`
  // (mutating) are two of the 17 tools the Issue enumerated as ungated.
  // ===========================================================================

  describe('Transport-level MCP authN gate (Issue #1269)', () => {
    it('enforce + no token rejects a previously-ungated read-only tool (list_sessions)', async () => {
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'list_sessions', {}, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
      expect(response.error).toContain('AGENT_CONSOLE_MCP_AUTH=enforce');
    });

    it('enforce + no token rejects a previously-ungated MUTATING tool (close_session)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/dir', agentId: 'claude-code' },
        { createdBy: 'owner-uuid-close' },
      );
      const sessionId = session.id;
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(app, mcpSessionId, 'close_session', {
        sessionId,
      }, nextId++);

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    it('warn + no token still allows a previously-ungated tool (list_sessions) -- regression: today\'s default behavior preserved', async () => {
      await remountMcpApp({ mcpAuthMode: 'warn', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: unknown[] };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessions).toBeDefined();
    });

    it('off + no token allows a previously-ungated tool (list_sessions) -- proceeds silently', async () => {
      await remountMcpApp({ mcpAuthMode: 'off', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      const data = parseToolResult(response) as { sessions: unknown[] };

      expect(response.result?.isError).toBeUndefined();
      expect(data.sessions).toBeDefined();
    });

    // No-localhost-exception guard. This test's purpose is to make a future
    // "but the request came from localhost" patch fail: the transport gate
    // resolves the caller ONLY from the Authorization bearer token; it has
    // no source-address / forwarded-header input to key a bypass off of.
    // Spoofing a loopback-shaped signal upstream must have zero effect.
    it('enforce + no token rejects even when the request claims a loopback origin via X-Forwarded-For (no localhost bypass exists)', async () => {
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: new McpTokenRegistry() });

      const response = await callToolExpectTransportRejection(
        app,
        mcpSessionId,
        'list_sessions',
        {},
        nextId++,
        { 'X-Forwarded-For': '127.0.0.1' },
      );

      expect(response.status).toBe(401);
      expect(response.error).toContain('MCP authentication required');
    });

    // Real client flow (AC: "MCP handshake under enforce"). A broken
    // handshake silences every agent, so this traverses initialize ->
    // notifications/initialized -> tools/list -> tools/call, all with the
    // SAME real bearer token presented from the very first request, through
    // the real `createMcpApp(...)`-produced Hono app via `app.request()`.
    it('MCP handshake under enforce: a token presented from the FIRST request (initialize) completes end-to-end through tools/list and tools/call', async () => {
      const registry = new McpTokenRegistry();
      const token = registry.mint({
        sessionId: 'handshake-session',
        workerId: 'handshake-worker',
        userId: 'handshake-user',
      });
      const agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: testEmbeddedAgentManagerStub });
      const mcpApp = createMcpApp({
        isManagedSession: () => false,
        sessionManager,
        repositoryManager,
        agentManager,
        agentDirectory,
        timerManager,
        conditionalWakeupManager,
        interactiveProcessManager,
        worktreeService,
        annotationService,
        interSessionMessageService: new InterSessionMessageService(),
        suggestSessionMetadata: mockSuggestSessionMetadata,
        createWorktreeWithSession,
        deleteWorktree,
        userRepository,
        artifactRepository,
        bookmarkRepository,
        broadcastToApp: () => {},
        findOpenPullRequest: mockFindOpenPullRequest,
        fetchPullRequestUrl: mockFetchPullRequestUrl,
        mcpAuthMode: 'enforce',
        mcpTokenRegistry: registry,
      });
      const handshakeApp = new Hono();
      handshakeApp.route('', mcpApp);
      const authHeaders = { Authorization: `Bearer ${token}` };

      // 1. initialize -- WITH the token from the first request.
      const initRes = await handshakeApp.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          ...authHeaders,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
          id: 1,
        }),
      });
      expect(initRes.status).toBe(200);
      const handshakeSessionId = initRes.headers.get('mcp-session-id') ?? '';

      // 2. notifications/initialized -- WITH the token.
      const initializedRes = await handshakeApp.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': handshakeSessionId,
          ...authHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      // Notifications return 202 Accepted (no JSON-RPC response body expected);
      // the load-bearing assertion is that this request was NOT rejected (401).
      expect(initializedRes.status).not.toBe(401);

      // 3. tools/list -- WITH the token.
      const listRes = await handshakeApp.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': handshakeSessionId,
          ...authHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 2 }),
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } };
      expect(listBody.result?.tools?.some((t) => t.name === 'list_sessions')).toBe(true);

      // 4. tools/call (list_sessions) -- WITH the token.
      const callRes = await handshakeApp.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': handshakeSessionId,
          ...authHeaders,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'list_sessions', arguments: {} },
          id: 3,
        }),
      });
      expect(callRes.status).toBe(200);
      const callBody = (await callRes.json()) as {
        result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      expect(callBody.result?.isError).toBeUndefined();
    });

    // Single-user regression (AC): a full tokenless call sequence succeeds
    // under the effective `warn` default (AUTH_MODE=none resolves
    // AGENT_CONSOLE_MCP_AUTH to `warn` via resolveMcpAuthMode) -- no token
    // required anywhere in the flow, matching today's behavior exactly.
    it('single-user regression: a full tokenless call sequence succeeds under the default warn mode (no mcpAuthMode override, mirrors AUTH_MODE=none)', async () => {
      await remountMcpApp(); // no authOpts: mcpAuthMode defaults via resolveMcpAuthMode(undefined, serverConfig.AUTH_MODE)

      const listResponse = await callTool(app, mcpSessionId, 'list_sessions', {}, nextId++);
      expect(listResponse.result?.isError).toBeUndefined();

      const agentsResponse = await callTool(app, mcpSessionId, 'list_agents', {}, nextId++);
      expect(agentsResponse.result?.isError).toBeUndefined();
    });
  });

  // ===========================================================================
  // MCP caller identity boot log wording (Issue #1399): the boot log's
  // #1107 reference used to claim "Restoring enforce-by-default is tracked
  // in Issue #1107", which sent an operator reading this log to a closed
  // Issue. Pin the corrected wording so a future edit cannot silently
  // reintroduce the stale "tracked" claim.
  // ===========================================================================

  describe('MCP caller identity boot log wording (Issue #1399)', () => {
    it('AUTH_MODE=multi-user + warn default logs the PR #1109 wording, not a stale "tracked" claim', async () => {
      const originalAuthMode = serverConfig.AUTH_MODE;
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
      const infoSpy = jest.spyOn(rootLogger, 'info');
      try {
        await remountMcpApp(); // no mcpAuthMode override: resolves to `warn` via resolveMcpAuthMode(undefined, 'multi-user')

        const bootLogCall = infoSpy.mock.calls.find(
          (call) => typeof call[0] === 'string' && call[0].includes('MCP caller identity running in warn mode'),
        );
        expect(bootLogCall).toBeDefined();
        const message = bootLogCall![0] as string;
        expect(message).toContain('PR #1109');
        expect(message).not.toContain('tracked');
      } finally {
        infoSpy.mockRestore();
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
      }
    });
  });

  // ===========================================================================
  // write_review_annotations / clear_review_annotations ownership (Issue #1486)
  // ===========================================================================
  //
  // Exhaustive ownership-gate coverage (caller owns / different caller /
  // ownerless / tokenless-under-enforce, for both tools) lives in the
  // dedicated review-annotations-ownership.test.ts. This block exists so
  // this file -- mcp-server.ts's exact-match sibling test -- also carries a
  // real, behavior-asserting case for the gate this Issue added.

  describe('write_review_annotations / clear_review_annotations ownership (Issue #1486)', () => {
    async function createGitDiffOwnedSession(createdBy: string): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy },
      );
      return { sessionId: session.id, workerId: session.workers.find((w) => w.type === 'git-diff')!.id };
    }

    it(
      'write_review_annotations: enforce mode rejects a verified caller whose identity belongs to a ' +
        'DIFFERENT session ("identity mismatch"), and nothing is written',
      async () => {
        const registry = new McpTokenRegistry();
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

        const { sessionId: sessionAId, workerId: workerAId } = await createGitDiffOwnedSession('owner-a-1486');
        const { sessionId: sessionBId, workerId: workerBId } = await createGitDiffOwnedSession('owner-b-1486');
        const token = registry.mint({ sessionId: sessionAId, workerId: workerAId, userId: 'owner-a-1486' });

        const response = await callTool(
          app,
          mcpSessionId,
          'write_review_annotations',
          {
            workerId: workerBId,
            sessionId: sessionBId,
            annotations: [{ file: 'src/foo.ts', startLine: 1, endLine: 2, reason: 'needs review' }],
            summary: { totalFiles: 1, reviewFiles: 1, mechanicalFiles: 0, confidence: 'medium' },
          },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBe(true);
        const data = parseToolResult(response) as { error: string };
        expect(data.error).toContain('identity mismatch');
        expect(annotationService.getAnnotations(workerBId)).toBeNull();
      },
    );

    it('write_review_annotations: enforce mode succeeds for a caller claiming their OWN session', async () => {
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

      const { sessionId, workerId } = await createGitDiffOwnedSession('owner-c-1486');
      const token = registry.mint({ sessionId, workerId, userId: 'owner-c-1486' });

      const response = await callTool(
        app,
        mcpSessionId,
        'write_review_annotations',
        {
          workerId,
          sessionId,
          annotations: [{ file: 'src/foo.ts', startLine: 1, endLine: 2, reason: 'needs review' }],
          summary: { totalFiles: 1, reviewFiles: 1, mechanicalFiles: 0, confidence: 'medium' },
        },
        nextId++,
        { Authorization: `Bearer ${token}` },
      );

      expect(response.result?.isError).toBeUndefined();
      expect(annotationService.getAnnotations(workerId)).not.toBeNull();
    });

    it(
      'clear_review_annotations: enforce mode rejects a verified caller whose identity belongs to a ' +
        'DIFFERENT session ("identity mismatch"), and the annotations survive untouched',
      async () => {
        const registry = new McpTokenRegistry();
        await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });

        const { sessionId: sessionAId, workerId: workerAId } = await createGitDiffOwnedSession('owner-d-1486');
        const { sessionId: sessionBId, workerId: workerBId } = await createGitDiffOwnedSession('owner-e-1486');
        annotationService.setAnnotations(
          workerBId,
          {
            annotations: [{ file: 'src/foo.ts', startLine: 1, endLine: 2, reason: 'needs review' }],
            summary: { totalFiles: 1, reviewFiles: 1, mechanicalFiles: 0, confidence: 'medium' },
          },
          { sessionId: sessionBId },
        );
        const token = registry.mint({ sessionId: sessionAId, workerId: workerAId, userId: 'owner-d-1486' });

        const response = await callTool(
          app,
          mcpSessionId,
          'clear_review_annotations',
          { workerId: workerBId, sessionId: sessionBId },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBe(true);
        const data = parseToolResult(response) as { error: string };
        expect(data.error).toContain('identity mismatch');
        expect(annotationService.getAnnotations(workerBId)).not.toBeNull();
      },
    );
  });

  // ===========================================================================
  // write_memo ownership
  // ===========================================================================
  //
  // `write_memo` overwrites a session's memo from a caller-supplied
  // `sessionId`; before the gate any caller could overwrite another session's
  // memo. The registry test (`session-claiming-tools.test.ts`) pins that the
  // gate is present and registered; these cases pin what it DOES.
  describe('write_memo ownership', () => {
    async function createOwnedSession(createdBy: string): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy },
      );
      return { sessionId: session.id, workerId: session.workers[0].id };
    }

    it('enforce mode rejects a verified caller whose identity belongs to a DIFFERENT session, and nothing is written', async () => {
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });
      const { sessionId: sessionAId, workerId: workerAId } = await createOwnedSession('memo-owner-a');
      const { sessionId: sessionBId } = await createOwnedSession('memo-owner-b');
      const token = registry.mint({ sessionId: sessionAId, workerId: workerAId, userId: 'memo-owner-a' });
      const writeMemoSpy = jest.spyOn(sessionManager, 'writeMemo');
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'write_memo',
          { sessionId: sessionBId, content: 'overwritten by a stranger' },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBe(true);
        const data = parseToolResult(response) as { error: string };
        expect(data.error).toContain('identity mismatch');
        expect(writeMemoSpy).not.toHaveBeenCalled();
      } finally {
        writeMemoSpy.mockRestore();
      }
    });

    it('enforce mode lets the owning caller write its own memo', async () => {
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });
      const { sessionId, workerId } = await createOwnedSession('memo-owner-c');
      const token = registry.mint({ sessionId, workerId, userId: 'memo-owner-c' });
      const writeMemoSpy = jest.spyOn(sessionManager, 'writeMemo');
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'write_memo',
          { sessionId, content: 'my own memo' },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBeUndefined();
        expect(writeMemoSpy).toHaveBeenCalledTimes(1);
        expect(writeMemoSpy).toHaveBeenCalledWith(sessionId, 'my own memo');
        const data = parseToolResult(response) as { success: boolean; sessionId: string; filePath: string; note: string };
        expect(data.success).toBe(true);
        expect(data.filePath).toBeTruthy();
        expect(data.note).toContain('not update the UI');
      } finally {
        writeMemoSpy.mockRestore();
      }
    });

    it('description states the one-memo-per-session replace rule and that editing the file directly does not update the UI', async () => {
      const listRes = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Mcp-Session-Id': mcpSessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: nextId++ }),
      });
      const listBody = (await listRes.json()) as { result?: { tools?: Array<{ name: string; description?: string }> } };
      const description = listBody.result?.tools?.find((t) => t.name === 'write_memo')?.description ?? '';

      expect(description).toContain('one memo per session');
      expect(description).toContain('replaces the whole memo');
      expect(description).toContain('editing the file at the returned path directly does not update it');
    });

    it('off mode with no token proceeds as before (the gate adds nothing to a tokenless call)', async () => {
      await remountMcpApp({ mcpAuthMode: 'off' });
      const { sessionId } = await createOwnedSession('memo-owner-d');
      const writeMemoSpy = jest.spyOn(sessionManager, 'writeMemo');
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'write_memo',
          { sessionId, content: 'tokenless write' },
          nextId++,
        );

        expect(response.result?.isError).toBeUndefined();
        expect(writeMemoSpy).toHaveBeenCalledTimes(1);
      } finally {
        writeMemoSpy.mockRestore();
      }
    });

    it('a session that does not exist is reported as not found, with the gate not consulted for it', async () => {
      await remountMcpApp({ mcpAuthMode: 'off' });
      const response = await callTool(
        app,
        mcpSessionId,
        'write_memo',
        { sessionId: 'no-such-session', content: 'x' },
        nextId++,
      );

      expect(response.result?.isError).toBe(true);
      const data = parseToolResult(response) as { error: string };
      expect(data.error).toContain('Session not found');
    });
  });

  // ===========================================================================
  // close_session ownership
  // ===========================================================================
  //
  // An agent closes only its own sessions (the UI's End Session is not gated).
  // The registry test pins that the gate is present; these cases pin what it
  // DOES. The transport-level "enforce + no token" rejection for this tool is
  // covered elsewhere in this file (401 before the tool runs).
  describe('close_session ownership', () => {
    async function createOwnedSession(createdBy: string): Promise<{ sessionId: string; workerId: string }> {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy },
      );
      return { sessionId: session.id, workerId: session.workers[0].id };
    }

    it('enforce mode rejects a verified caller closing a DIFFERENT owner\'s session; deleteSession is not called and the session survives', async () => {
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });
      const { sessionId: sessionAId, workerId: workerAId } = await createOwnedSession('close-owner-a');
      const { sessionId: sessionBId } = await createOwnedSession('close-owner-b');
      const token = registry.mint({ sessionId: sessionAId, workerId: workerAId, userId: 'close-owner-a' });
      const deleteSpy = jest.spyOn(sessionManager, 'deleteSession');
      try {
        const response = await callTool(
          app,
          mcpSessionId,
          'close_session',
          { sessionId: sessionBId },
          nextId++,
          { Authorization: `Bearer ${token}` },
        );

        expect(response.result?.isError).toBe(true);
        const data = parseToolResult(response) as { error: string };
        expect(data.error).toContain('identity mismatch');
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(sessionManager.getSession(sessionBId)).toBeDefined();
      } finally {
        deleteSpy.mockRestore();
      }
    });

    it('returns an error result with a retry message while a conversion holds the session', async () => {
      await remountMcpApp({ mcpAuthMode: 'off' });
      const { sessionId } = await createOwnedSession('close-owner-busy');
      expect(sessionManager.acquireSessionLifecycleLock(sessionId)).toBe(true);

      const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++);

      expect(response.result?.isError).toBe(true);
      expect((parseToolResult(response) as { error: string }).error).toContain('retry the deletion');
      expect(sessionManager.getSession(sessionId)).toBeDefined();
    });

    it('enforce mode lets the owning caller close its own session', async () => {
      const registry = new McpTokenRegistry();
      await remountMcpApp({ mcpAuthMode: 'enforce', mcpTokenRegistry: registry });
      const { sessionId, workerId } = await createOwnedSession('close-owner-c');
      const token = registry.mint({ sessionId, workerId, userId: 'close-owner-c' });

      const response = await callTool(
        app,
        mcpSessionId,
        'close_session',
        { sessionId },
        nextId++,
        { Authorization: `Bearer ${token}` },
      );

      expect(response.result?.isError).toBeUndefined();
      const data = parseToolResult(response) as { sessionId: string; deleted: boolean };
      expect(data).toEqual({ sessionId, deleted: true });
      expect(sessionManager.getSession(sessionId)).toBeUndefined();
    });

    it('off mode with no token proceeds as before (the gate adds nothing to a tokenless call)', async () => {
      await remountMcpApp({ mcpAuthMode: 'off' });
      const { sessionId } = await createOwnedSession('close-owner-d');

      const response = await callTool(app, mcpSessionId, 'close_session', { sessionId }, nextId++);

      expect(response.result?.isError).toBeUndefined();
      expect(sessionManager.getSession(sessionId)).toBeUndefined();
    });
  });
});
