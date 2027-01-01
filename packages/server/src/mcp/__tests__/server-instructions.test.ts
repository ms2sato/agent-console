/**
 * Server `instructions` at MCP `initialize` (Issue #2318).
 *
 * Mounting boilerplate mirrors `create-todo.test.ts` (same imports, same
 * `beforeEach`/`afterEach`/`mountMcpApp` shape), drives the REAL
 * `createMcpApp` handler chain through the real `/mcp` HTTP surface, and
 * asserts through `initializeMcpWithResult` / `listTools`
 * (`mcp-protocol-test-helpers.ts`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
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
import { JsonSessionRepository } from '../../repositories/index.js';
import { SqliteRepositoryRepository } from '../../repositories/sqlite-repository-repository.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SqliteArtifactRepository } from '../../repositories/sqlite-artifact-repository.js';
import { SqliteBookmarkRepository } from '../../repositories/sqlite-bookmark-repository.js';
import { SqliteTodoRepository } from '../../repositories/sqlite-todo-repository.js';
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
import { initializeMcpWithResult, listTools } from './mcp-protocol-test-helpers.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { MCP_SERVER_INSTRUCTIONS, MCP_SERVER_INSTRUCTIONS_MAX_CHARS } from '../server-instructions.js';

const TEST_CONFIG_DIR = '/test/config-server-instructions';
const TEST_REPO_PATH = '/test/repo-server-instructions';
const TEST_REPO_ID = 'repo-server-instructions';

describe('MCP server instructions (Issue #2318)', () => {
  const ptyFactory = createMockPtyFactory();
  let app: Hono;
  let sessionManager: SessionManager;
  let repositoryManager: RepositoryManager;
  let agentManager: AgentManager;
  let userRepository: SqliteUserRepository;
  let artifactRepository: SqliteArtifactRepository;
  let todoRepository: SqliteTodoRepository;
  let testJobQueue: JobQueue;
  let worktreeService: WorktreeService;
  let agentDirectory: AgentDirectory;

  async function mountMcpApp(): Promise<void> {
    const mcpApp = createMcpApp({
      isManagedSession: () => false,
      sessionManager,
      repositoryManager,
      agentManager,
      agentDirectory,
      timerManager: new TimerManager(() => {}),
      conditionalWakeupManager: new ConditionalWakeupManager(async () => 'delivered'),
      interactiveProcessManager: new InteractiveProcessManager(() => {}, () => {}),
      worktreeService,
      annotationService: new AnnotationService(),
      interSessionMessageService: new InterSessionMessageService(),
      suggestSessionMetadata: async () => ({ branch: 'unused', title: 'unused' }),
      createWorktreeWithSession,
      deleteWorktree,
      userRepository,
      artifactRepository,
      bookmarkRepository: new SqliteBookmarkRepository(getDatabase()),
      todoRepository,
      broadcastToApp: () => {},
      findOpenPullRequest: async () => null,
      fetchPullRequestUrl: async () => null,
    });
    app = new Hono();
    app.route('', mcpApp);
  }

  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      // The data root must exist before any session-data writer runs: the
      // trusted-root walker verifies it and never creates it (production
      // creates it at boot; session-data-path.md section 2).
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
    todoRepository = new SqliteTodoRepository(db);

    const sessionRepository = new JsonSessionRepository(`${process.env.AGENT_CONSOLE_HOME}/sessions.json`);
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
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  it('is not empty and stays within the documented character budget', () => {
    expect(MCP_SERVER_INSTRUCTIONS.length).toBeGreaterThan(0);
    expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(MCP_SERVER_INSTRUCTIONS_MAX_CHARS);
  });

  it('sends MCP_SERVER_INSTRUCTIONS verbatim as the initialize result instructions field', async () => {
    const { result } = await initializeMcpWithResult(app);
    expect(result.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
  });

  it('names only real, registered tools via its backticked snake_case identifiers', async () => {
    const identifiers = Array.from(
      MCP_SERVER_INSTRUCTIONS.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g),
      (m) => m[1],
    );
    expect(identifiers.length).toBeGreaterThan(0);

    const { sessionId } = await initializeMcpWithResult(app);
    const tools = await listTools(app, sessionId);
    const toolNames = new Set(tools.map((t) => t.name));

    for (const identifier of identifiers) {
      expect(toolNames.has(identifier)).toBe(true);
    }
  });

  it('tells the agent create_timer can fire once at a date with fireAt, and create_timer accepts that parameter', async () => {
    expect(MCP_SERVER_INSTRUCTIONS).toContain('`create_timer` for a periodic check or, with `fireAt`, a one-time reminder');

    const { sessionId } = await initializeMcpWithResult(app);
    const tools = await listTools(app, sessionId);
    const createTimer = tools.find((t) => t.name === 'create_timer');
    expect(createTimer).toBeDefined();
    expect(JSON.stringify(createTimer)).toContain('fireAt');
  });

  it('keeps write_memo / create_html_artifact / create_todo descriptions within the 4096-char tool-description budget', async () => {
    const { sessionId } = await initializeMcpWithResult(app);
    const tools = await listTools(app, sessionId);

    for (const name of ['write_memo', 'create_html_artifact', 'create_todo']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool?.description?.length ?? 0).toBeGreaterThan(0);
      expect(tool?.description?.length ?? 0).toBeLessThanOrEqual(4096);
    }
  });
});
