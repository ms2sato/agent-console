/**
 * Scope boundary of the shared-account rule for `update_html_artifact`.
 *
 * Artifacts owned by a registered shared account are deletable by every
 * authenticated user (see `delete-html-artifact.test.ts`), but updating stays
 * owner-only by `session.createdBy` comparison. This file pins that limit, and
 * that the same registry state that lets `delete_html_artifact` succeed does
 * not let `update_html_artifact` through. Harness mirrors
 * `delete-html-artifact.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { readArtifactFile } from '../../lib/artifact-storage.js';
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
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import { McpTokenRegistry, type McpAuthMode } from '../mcp-auth.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { createWorktreeWithSession } from '../../services/worktree-creation-service.js';
import { deleteWorktree } from '../../services/worktree-deletion-service.js';
import { initializeMcp, callTool, parseToolResult } from './mcp-protocol-test-helpers.js';
import type { AppServerMessage } from '@agent-console/shared';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';

const TEST_CONFIG_DIR_PREFIX = 'agent-console-update-shared-boundary-test-';
const TEST_REPO_PATH = '/test/repo-1371';
const TEST_REPO_ID = 'repo-1371';

describe('update_html_artifact -- shared-account scope boundary', () => {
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
  /** The live registry handed to the MCP app; tests register/unregister on it at runtime. */
  let sharedAccountRegistry: SharedAccountRegistry;
  let nextId: number;
  let worktreeService: WorktreeService;
  let agentDirectory: AgentDirectory;
  const originalAgentConsoleHome = process.env.AGENT_CONSOLE_HOME;
  /** Real (non-memfs) directory; see create-html-artifact.test.ts's file header for why. */
  let testConfigDir: string | undefined;

  async function mountMcpApp(authOpts?: {
    mcpAuthMode?: McpAuthMode;
    mcpTokenRegistry?: McpTokenRegistry;
    broadcastToApp?: (msg: AppServerMessage) => void;
    /** Leave the optional `sharedAccountRegistry` dependency absent (production always passes it). */
    omitSharedAccountRegistry?: boolean;
  }): Promise<void> {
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
      bookmarkRepository,
      sharedAccountRegistry: authOpts?.omitSharedAccountRegistry ? undefined : sharedAccountRegistry,
      broadcastToApp: authOpts?.broadcastToApp ?? (() => {}),
      findOpenPullRequest: async () => null,
      fetchPullRequestUrl: async () => null,
      mcpAuthMode: authOpts?.mcpAuthMode,
      mcpTokenRegistry: authOpts?.mcpTokenRegistry,
    });
    app = new Hono();
    app.route('', mcpApp);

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

  beforeEach(async () => {
    await closeDatabase();
    testConfigDir = path.join(os.tmpdir(), `${TEST_CONFIG_DIR_PREFIX}${randomUUID()}`);
    setupMemfs({
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      // The data root must exist before any session-data writer runs: the
      // trusted-root walker verifies it and never creates it (production
      // creates it at boot; session-data-path.md section 2). It is created
      // in the memfs volume, which is what `fs/promises` resolves to here.
      [testConfigDir]: null,
    });
    process.env.AGENT_CONSOLE_HOME = testConfigDir;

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

    sharedAccountRegistry = SharedAccountRegistry.createDisabled();
    await mountMcpApp({ mcpAuthMode: 'off' });
    nextId = 10;
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    if (testConfigDir) {
      Bun.spawnSync(['rm', '-rf', testConfigDir]);
      testConfigDir = undefined;
    }
    if (originalAgentConsoleHome !== undefined) {
      process.env.AGENT_CONSOLE_HOME = originalAgentConsoleHome;
    } else {
      delete process.env.AGENT_CONSOLE_HOME;
    }
  });

  async function createOwnedSession(
    osUid: number,
    username: string,
  ): Promise<{ sessionId: string; userId: string; workerId: string }> {
    const owner = await userRepository.upsertByOsUid(osUid, username, `/home/${username}`);
    const session = await sessionManager.createSession(
      { type: 'quick', locationPath: TEST_REPO_PATH },
      { createdBy: owner.id },
    );
    return { sessionId: session.id, userId: owner.id, workerId: session.workers.find((w) => w.type === 'agent')!.id };
  }

  async function createArtifactViaTool(sessionId: string, content = '<html><body>to be deleted</body></html>'): Promise<string> {
    const response = await callTool(app, mcpSessionId, 'create_html_artifact', { content, sessionId }, nextId++);
    expect(response.result?.isError).toBeUndefined();
    const data = parseToolResult(response) as { artifactId: string };
    return data.artifactId;
  }

  async function updateAs(sessionId: string, artifactId: string, content: string) {
    return callTool(app, mcpSessionId, 'update_html_artifact', { artifactId, content, sessionId }, nextId++);
  }

  it('refuses an update from a different user even though the artifact belongs to a registered shared account, while delete is allowed for the same caller', async () => {
    const shared = await createOwnedSession(7200, 'shared-acct-update');
    const artifactId = await createArtifactViaTool(shared.sessionId, '<html><body>original</body></html>');
    const caller = await createOwnedSession(7201, 'shared-update-caller');
    sharedAccountRegistry.register({ userId: shared.userId, username: 'shared-acct-update', resolvable: true });

    const response = await updateAs(caller.sessionId, artifactId, '<html><body>hijacked</body></html>');

    expect(response.result?.isError).toBe(true);
    expect((parseToolResult(response) as { error: string }).error).toContain('do not own');
    expect(await readArtifactFile(shared.userId, artifactId)).toBe('<html><body>original</body></html>');

    // Same caller, same registry state: delete succeeds (the rule applies to delete only).
    const deleted = await callTool(app, mcpSessionId, 'delete_html_artifact', { artifactId, sessionId: caller.sessionId }, nextId++);
    expect(deleted.result?.isError).toBeUndefined();
    expect(await artifactRepository.findById(artifactId)).toBeNull();
  });

  it('still lets a session of the shared account itself update its own artifact', async () => {
    const shared = await createOwnedSession(7202, 'shared-acct-self-update');
    const artifactId = await createArtifactViaTool(shared.sessionId, '<html><body>v1</body></html>');
    sharedAccountRegistry.register({ userId: shared.userId, username: 'shared-acct-self-update', resolvable: true });

    const response = await updateAs(shared.sessionId, artifactId, '<html><body>v2</body></html>');

    expect(response.result?.isError).toBeUndefined();
    expect(await readArtifactFile(shared.userId, artifactId)).toBe('<html><body>v2</body></html>');
  });
});
