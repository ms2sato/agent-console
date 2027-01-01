/**
 * `delegate_to_worktree` when the embedded agent's start gives way (`ActivationSupersededError`): the answer
 * says the worker is gone if it was deleted, and is an ordinary success if a worker is still there. The
 * activation is stubbed on a real SessionManager; the harness follows delegate-embedded-agent-activation.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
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
import { ActivationSupersededError } from '../../services/worker-manager.js';
import { McpTokenRegistry } from '../mcp-auth.js';
import { createWorktreeWithSession } from '../../services/worktree-creation-service.js';
import { deleteWorktree } from '../../services/worktree-deletion-service.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import type { SpawnAsUserFn, SpawnAsUserOpts } from '../../services/privilege-elevation.js';
import type { runAsUser } from '../../services/privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { initializeMcp, callTool, parseToolResult } from './mcp-protocol-test-helpers.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';

const TEST_CONFIG_DIR = '/test/config-1260';
const TEST_REPO_PATH = '/test/repo-1260';
const TEST_REPO_ID = 'repo-1260';

/**
 * Fake spawnAsUser for the embedded-agent loop subprocess, with a `pushLine`
 * hook to emit NDJSON events on stdout (unlike routes-embedded-agent.test.ts's
 * `makeFakeSpawn`, which never emits stdout on its own -- this file needs to
 * simulate a `ready` event to exercise `maybeDeliverInitialPrompt`).
 * Single-shot (one spawn per fake instance), matching the existing pattern.
 */
function makeFakeEmbeddedSpawn(): {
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
    end: () => {
      return 0;
    },
    flush: () => 0,
  };

  const subprocess: FakeSubprocess = {
    pid: 9999,
    exited,
    stdin,
    stdout,
    stderr,
    kill: () => {},
  };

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

/**
 * Always-success fake for WorkerManager's `runAsUser`-shaped elevation calls
 * (prompt-file write for an agent-worker initialPrompt, mirrors
 * mcp-server.test.ts's `fakeRunAsUserAlwaysSuccess`). Not AUTH_MODE-gated --
 * needed even in single-user mode for the terminal-agent regression test
 * below, which has a non-empty `initialPrompt`.
 */
const fakeRunAsUserAlwaysSuccess: typeof runAsUser = async () => ({
  stdout: '',
  stderr: '',
  exitCode: 0,
  timedOut: false, cwdFailed: false,
});

describe('delegate_to_worktree: an embedded start that gave way', () => {
  const ptyFactory = createMockPtyFactory();
  let app: Hono;
  let sessionManager: SessionManager;
  let repositoryManager: RepositoryManager;
  let agentManager: AgentManager;
  let embeddedAgentManager: EmbeddedAgentManager;
  let worktreeService: WorktreeService;
  let userRepository: SqliteUserRepository;
  let testJobQueue: JobQueue;
  let mcpSessionId: string;
  let fake: ReturnType<typeof makeFakeEmbeddedSpawn>;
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

    fake = makeFakeEmbeddedSpawn();

    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
    embeddedAgentManager = await EmbeddedAgentManager.create(new SqliteEmbeddedAgentRepository(db));
    userRepository = new SqliteUserRepository(db);
    const artifactRepository = new SqliteArtifactRepository(db);
    const bookmarkRepository = new SqliteBookmarkRepository(db);

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);
    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager,
      embeddedAgentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      annotationService: new AnnotationService(),
      runAsUserImpl: fakeRunAsUserAlwaysSuccess,
      spawnAsUserFn: fake.fn,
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

    worktreeService = new WorktreeService({
      db,
      runAsUserImpl: async (opts) => {
        const tokens = Array.from(opts.command.matchAll(/'([^']*)'/g)).map((m) => m[1]);
        const wtPath = tokens.find((t) => t.includes('/worktrees/wt-'));
        if (wtPath) {
          const fs = await import('fs');
          fs.mkdirSync(wtPath, { recursive: true });
        }
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      },
    });

    const agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: embeddedAgentManager });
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
      broadcastToApp: () => {},
      findOpenPullRequest: async () => null,
      fetchPullRequestUrl: async () => null,
    });
    app = new Hono();
    app.route('', mcpApp);
    mcpSessionId = await initializeMcp(app);
    nextId = 10;
  });

  afterEach(async () => {
    if (sessionManager) {
      for (const session of sessionManager.getAllSessions()) {
        for (const worker of session.workers) {
          if (worker.type === 'embedded-agent' && worker.activated) {
            const deactivatePromise = sessionManager.deactivateEmbeddedAgentWorker(session.id, worker.id);
            fake.simulateExit(0);
            await deactivatePromise;
          }
        }
      }
    }
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
  });

  async function createEmbeddedAgentDef(): Promise<string> {
    const def = await embeddedAgentManager.createEmbeddedAgent(
      { engine: 'openai-api', name: 'Stub embedded agent', provider: { baseUrl: 'http://localhost:9/v1', model: 'stub-model' } },
      'creator-user-id',
    );
    return def.id;
  }

  async function delegate(branch: string, activation: (sessionId: string, workerId: string) => Promise<void>) {
    const embeddedAgentId = await createEmbeddedAgentDef();
    const alice = await userRepository.upsertByOsUid(5001, 'alice', '/home/alice');
    const parent = await sessionManager.createSession({ type: 'quick', locationPath: TEST_REPO_PATH }, { createdBy: alice.id });
    const spy = spyOn(sessionManager, 'activateEmbeddedAgentWorker').mockImplementation(activation);
    const response = await callTool(app, mcpSessionId, 'delegate_to_worktree', {
      repositoryId: TEST_REPO_ID,
      prompt: 'Do the thing',
      branch,
      baseBranch: 'main',
      useRemote: false,
      agentId: embeddedAgentId,
      parentSessionId: parent.id,
      parentWorkerId: parent.workers.find((w) => w.type === 'agent')!.id,
      skipMessageCallbackPrompt: true,
    }, nextId++);
    expect(spy).toHaveBeenCalledTimes(1);
    const [sessionId, workerId] = spy.mock.calls[0]!;
    return { response, sessionId, workerId };
  }

  // Catches: the superseded error reported as an activation failure, and a success answer naming a worker
  // that no longer exists (the `getWorker` check removed).
  it('says the worker is not found when it was deleted while starting', async () => {
    const { response, sessionId, workerId } = await delegate('feat/superseded-deleted', async (s, w) => {
      await sessionManager.deleteWorker(s, w);
      throw new ActivationSupersededError();
    });

    expect(response.result?.isError).toBe(true);
    expect((parseToolResult(response) as { error: string }).error).toBe(`Worker ${workerId} not found in session ${sessionId}`);
  });

  // Catches: `nullIfSuperseded` removed, which turns a start that gave way to a replacement or a stop (the
  // worker is still there) into an activation failure.
  it('answers success when the start gave way and the worker is still in the session', async () => {
    const { response, sessionId, workerId } = await delegate('feat/superseded-kept', async () => {
      throw new ActivationSupersededError();
    });

    expect(response.result?.isError).toBeUndefined();
    expect(parseToolResult(response)).toMatchObject({ sessionId, workerId });
  });

  // Control. Catches: every activation error swallowed, not only the superseded one.
  it('still reports an ordinary activation error as a failure', async () => {
    const { response } = await delegate('feat/superseded-control', async () => {
      throw new Error('spawn failed');
    });

    expect(response.result?.isError).toBe(true);
    expect((parseToolResult(response) as { error: string }).error).toContain('embedded agent failed to activate');
  });
});
