/**
 * Cross-Package Boundary Test: update_repository MCP tool
 *
 * Verifies that the update_repository MCP tool's payload round-trips
 * through valibot's UpdateRepositoryRequestSchema at the persistence
 * layer and lands in SQLite exactly as sent — catches schema drift
 * between the MCP tool's zod input and the SQLite update layer's
 * RepositoryUpdates shape that unit tests on either side can miss.
 *
 * This file wires the repository lifecycle callbacks itself; the production
 * wiring (`setupWebSocketRoutes` -> `onRepositoryNameChanged`) is pinned in
 * packages/server/src/websocket/__tests__/routes-repository-rename.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { setupMemfs, cleanupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyFactory } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { mockProcess, resetProcessMock } from '@agent-console/server/src/__tests__/utils/mock-process-helper';
import { resetGitMocks } from '@agent-console/server/src/__tests__/utils/mock-git-helper';
import { initializeDatabase, closeDatabase, getDatabase } from '@agent-console/server/src/database/connection';
import { JobQueue } from '@agent-console/server/src/jobs/job-queue';
import { registerJobHandlers } from '@agent-console/server/src/jobs/handlers';
import { WorkerOutputFileManager } from '@agent-console/server/src/lib/worker-output-file';
import { SessionManager } from '@agent-console/server/src/services/session-manager';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { AgentManager } from '@agent-console/server/src/services/agent-manager';
import { SqliteAgentRepository } from '@agent-console/server/src/repositories/sqlite-agent-repository';
import { JsonSessionRepository } from '@agent-console/server/src/repositories/index';
import { SqliteRepositoryRepository } from '@agent-console/server/src/repositories/sqlite-repository-repository';
import { SqliteUserRepository } from '@agent-console/server/src/repositories/sqlite-user-repository';
import { SqliteArtifactRepository } from '@agent-console/server/src/repositories/sqlite-artifact-repository';
import { SqliteBookmarkRepository } from '@agent-console/server/src/repositories/sqlite-bookmark-repository';
import { AnnotationService } from '@agent-console/server/src/services/annotation-service';
import { AgentDirectory } from '@agent-console/server/src/services/agent-directory';
import { InteractiveProcessManager } from '@agent-console/server/src/services/interactive-process-manager';
import { InterSessionMessageService } from '@agent-console/server/src/services/inter-session-message-service';
import { TimerManager } from '@agent-console/server/src/services/timer-manager';
import { ConditionalWakeupManager } from '@agent-console/server/src/services/conditional-wakeup-manager';
import { WorktreeService } from '@agent-console/server/src/services/worktree-service';
import { RepositoryManager } from '@agent-console/server/src/services/repository-manager';
import { createMcpApp, type McpDependencies } from '@agent-console/server/src/mcp/mcp-server';
import { createWorktreeWithSession } from '@agent-console/server/src/services/worktree-creation-service';
import { deleteWorktree } from '@agent-console/server/src/services/worktree-deletion-service';
import { McpTokenRegistry } from '@agent-console/server/src/mcp/mcp-auth';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup } from '@agent-console/server/src/__tests__/utils/repository-lookup-mock';
import { createEmptyEmbeddedAgentSurface } from './test-utils';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import * as v from 'valibot';
import { AppServerMessageSchema, type AppServerMessage } from '@agent-console/shared';
import {
  createTestApp,
  setupTestEnvironment,
  cleanupTestEnvironment,
  getTestConfigDir,
} from '@agent-console/server/src/__tests__/test-utils';
import { createTestContext, shutdownAppContext, type AppContext } from '@agent-console/server/src/app-context';

const TEST_CONFIG_DIR = '/test/config';
const TEST_REPO_PATH = '/test/repo';
const ptyFactory = createMockPtyFactory();

// ---------- MCP helpers ----------

async function initializeMcp(app: Hono): Promise<string> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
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
  const sessionId = res.headers.get('mcp-session-id') ?? '';
  await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return sessionId;
}

async function callTool(
  app: Hono,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<{ result?: { content: Array<{ type: string; text: string }>; isError?: boolean }; error?: unknown }> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionId,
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

function parseToolResult(response: Awaited<ReturnType<typeof callTool>>): unknown {
  const text = response.result?.content?.[0]?.text;
  if (!text) return undefined;
  return JSON.parse(text);
}

// ---------- Tests ----------

describe('update_repository MCP boundary: SQLite round-trip', () => {
  let app: Hono;
  let mcpSessionId: string;
  let testJobQueue: JobQueue;
  let conditionalWakeupManager: ConditionalWakeupManager;
  let interactiveProcessManager: InteractiveProcessManager;
  let timerManager: TimerManager;
  let nextId: number;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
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
    const agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    const sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      annotationService: new AnnotationService(),
    });

    // Persist a repository directly via the SQLite repository so the MCP
    // tool has something to update. The RepositoryManager loads existing
    // rows during `create()`, and the memfs `.git/HEAD` fixture above
    // keeps the path-existence check happy.
    const sqliteRepoRepo = new SqliteRepositoryRepository(db);
    await sqliteRepoRepo.save({
      id: 'repo-1',
      name: 'my-repo',
      path: TEST_REPO_PATH,
      createdAt: new Date().toISOString(),
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
      description: 'initial description',
    });

    const repositoryManager = await RepositoryManager.create({
      jobQueue: testJobQueue,
      repository: sqliteRepoRepo,
    });

    timerManager = new TimerManager(() => {});
    conditionalWakeupManager = new ConditionalWakeupManager(async () => 'delivered');
    interactiveProcessManager = new InteractiveProcessManager(() => {}, () => {});

    const deps: McpDependencies = {
      isManagedSession: () => false,
      sessionManager,
      repositoryManager,
      agentManager,
      agentDirectory: new AgentDirectory({ terminal: agentManager, embedded: createEmptyEmbeddedAgentSurface() }),
      timerManager,
      conditionalWakeupManager,
      interactiveProcessManager,
      worktreeService: new WorktreeService({ db }),
      annotationService: new AnnotationService(),
      interSessionMessageService: new InterSessionMessageService(),
      suggestSessionMetadata: mock(async () => ({ branch: 'feat/test', title: 'Test' })),
      createWorktreeWithSession,
      deleteWorktree,
      userRepository: new SqliteUserRepository(db),
      artifactRepository: new SqliteArtifactRepository(db),
      bookmarkRepository: new SqliteBookmarkRepository(db),
      broadcastToApp: () => {},
      findOpenPullRequest: mock(async () => null),
      fetchPullRequestUrl: mock(async () => null),
    };
    const mcpApp = createMcpApp(deps);

    app = new Hono();
    app.route('', mcpApp);
    mcpSessionId = await initializeMcp(app);
    nextId = 10;
  });

  afterEach(async () => {
    timerManager.disposeAll();
    await conditionalWakeupManager.disposeAll();
    interactiveProcessManager.disposeAll();
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
  });

  it('update_repository writes to SQLite and is readable via a fresh SqliteRepositoryRepository', async () => {
    const response = await callTool(app, mcpSessionId, 'update_repository', {
      repositoryId: 'repo-1',
      setupCommand: 'bun install',
      cleanupCommand: 'bun run cleanup',
      pauseCommand: 'docker compose stop',
      resumeCommand: 'docker compose start',
      description: 'updated via MCP',
      envVars: 'FOO=bar',
    }, nextId++);

    expect(response.result?.isError).toBeUndefined();

    const data = parseToolResult(response) as {
      repository?: Record<string, unknown>;
    };
    expect(data.repository).toBeDefined();
    expect(data.repository!.id).toBe('repo-1');
    expect(data.repository!.setupCommand).toBe('bun install');
    expect(data.repository!.cleanupCommand).toBe('bun run cleanup');
    expect(data.repository!.pauseCommand).toBe('docker compose stop');
    expect(data.repository!.resumeCommand).toBe('docker compose start');
    expect(data.repository!.description).toBe('updated via MCP');
    // envVars must not be echoed back — that would create a read channel
    // for stored plaintext secrets via an arbitrary write call.
    expect(data.repository).not.toHaveProperty('envVars');

    // Instantiate a NEW SqliteRepositoryRepository against the same DB and
    // verify the update actually hit SQLite, not just the in-memory
    // RepositoryManager cache.
    const fresh = new SqliteRepositoryRepository(getDatabase());
    const stored = await fresh.findById('repo-1');
    expect(stored).not.toBeNull();
    expect(stored!.setupCommand).toBe('bun install');
    expect(stored!.cleanupCommand).toBe('bun run cleanup');
    expect(stored!.pauseCommand).toBe('docker compose stop');
    expect(stored!.resumeCommand).toBe('docker compose start');
    expect(stored!.description).toBe('updated via MCP');
    expect(stored!.envVars).toBe('FOO=bar');
  });

  it('update_repository returns a structured MCP tool error for an unknown repositoryId', async () => {
    const response = await callTool(app, mcpSessionId, 'update_repository', {
      repositoryId: 'nonexistent-id',
      setupCommand: 'bun install',
    }, nextId++);

    expect(response.result?.isError).toBe(true);

    const data = parseToolResult(response) as { error?: string };
    expect(data.error).toContain('nonexistent-id');
  });
});

// ---------- REST rename: PATCH { name } -> repository-updated + session-updated ----------

describe('PATCH /api/repositories/:id { name } boundary: stored name and wire frames', () => {
  let ctx: AppContext;
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let frames: AppServerMessage[];
  const REPO_A = '/test/repo-rename-a';
  const REPO_B = '/test/repo-rename-b';

  const patch = (id: string, body: unknown) =>
    app.request(`/api/repositories/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    await setupTestEnvironment();
    ctx = await createTestContext({ ptyProvider: createMockPtyProvider(), assertSpawnCwdFn: async () => {} });
    setupMemfs({
      [`${getTestConfigDir()}/.keep`]: '',
      [`${REPO_A}/.git/HEAD`]: 'ref: refs/heads/main',
      [`${REPO_B}/.git/HEAD`]: 'ref: refs/heads/main',
      '/test/wt-a1/.keep': '',
      '/test/wt-a2/.keep': '',
      '/test/wt-b1/.keep': '',
    });
    frames = [];
    // Same wiring as packages/server/src/websocket/routes.ts: the repository
    // frame first, then the live sessions re-broadcast on an actual name change.
    // The frames are round-tripped through JSON like the real wire.
    const capture = (frame: AppServerMessage) => { frames.push(JSON.parse(JSON.stringify(frame))); };
    ctx.repositoryManager.setLifecycleCallbacks({
      onRepositoryCreated: () => {},
      onRepositoryUpdated: (repository) => capture({ type: 'repository-updated', repository: { ...repository, clonedSourceRepoPath: null } }),
      onRepositoryNameChanged: (repository) => ctx.sessionManager.notifyRepositorySessionsUpdated(repository.id),
      onRepositoryDeleted: () => {},
      onOrchestratorDesignationChanged: () => {},
    });
    ctx.sessionManager.setSessionLifecycleCallbacks({
      onSessionUpdated: (session) => capture({ type: 'session-updated', session }),
    });
    app = await createTestApp(ctx);
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  it('returns 200 with the new name, persists it, and emits repository-updated then session-updated frames that parse through the client schema', async () => {
    const repoA = await ctx.repositoryManager.registerRepository(REPO_A);
    const repoB = await ctx.repositoryManager.registerRepository(REPO_B);
    const mk = (repositoryId: string, locationPath: string, worktreeId: string) =>
      ctx.sessionManager.createSession({ type: 'worktree', locationPath, repositoryId, worktreeId, agentId: 'claude-code-builtin' });
    const a1 = await mk(repoA.id, '/test/wt-a1', 'wt-a1');
    const a2 = await mk(repoA.id, '/test/wt-a2', 'wt-a2');
    const b1 = await mk(repoB.id, '/test/wt-b1', 'wt-b1');
    frames.length = 0;

    const res = await patch(repoA.id, { name: '  Renamed Display Label  ' });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { repository: { name: string } }).repository.name).toBe('Renamed Display Label');
    expect((await new SqliteRepositoryRepository(ctx.db).findById(repoA.id))?.name).toBe('Renamed Display Label');

    for (const frame of frames) {
      const parsed = v.safeParse(AppServerMessageSchema, frame);
      if (!parsed.success) {
        throw new Error(`frame ${frame.type} failed the client schema: ${JSON.stringify(parsed.issues.map((i) => i.message))}`);
      }
    }
    expect(frames.map((f) => f.type)).toEqual(['repository-updated', 'session-updated', 'session-updated']);
    const [repoFrame, ...sessionFrames] = frames;
    if (repoFrame.type !== 'repository-updated') throw new Error('unreachable');
    expect(repoFrame.repository.name).toBe('Renamed Display Label');
    const sessionIds = sessionFrames.map((f) => (f.type === 'session-updated' ? f.session.id : ''));
    expect(sessionIds.sort()).toEqual([a1.id, a2.id].sort());
    expect(sessionIds).not.toContain(b1.id);
    for (const frame of sessionFrames) {
      if (frame.type !== 'session-updated' || frame.session.type !== 'worktree') throw new Error('unexpected frame');
      expect(frame.session.repositoryName).toBe('Renamed Display Label');
    }
  });

  it('emits no session-updated frame for a same-value rename or when no live session exists', async () => {
    const repoA = await ctx.repositoryManager.registerRepository(REPO_A);
    await ctx.sessionManager.createSession({ type: 'worktree', locationPath: '/test/wt-a1', repositoryId: repoA.id, worktreeId: 'wt-a1', agentId: 'claude-code-builtin' });
    const repoB = await ctx.repositoryManager.registerRepository(REPO_B);
    frames.length = 0;

    expect((await patch(repoA.id, { name: repoA.name })).status).toBe(200);
    expect(frames.map((f) => f.type)).toEqual(['repository-updated']);

    frames.length = 0;
    expect((await patch(repoB.id, { name: 'No Live Sessions' })).status).toBe(200);
    expect(frames.map((f) => f.type)).toEqual(['repository-updated']);
  });

  it('returns 400 for whitespace-only and null names, leaving the stored name unchanged and emitting nothing', async () => {
    const repoA = await ctx.repositoryManager.registerRepository(REPO_A);
    frames.length = 0;

    for (const name of ['   ', null]) {
      const res = await patch(repoA.id, { name });
      expect(res.status).toBe(400);
    }

    expect((await new SqliteRepositoryRepository(ctx.db).findById(repoA.id))?.name).toBe(repoA.name);
    expect(frames).toEqual([]);
  });
});
