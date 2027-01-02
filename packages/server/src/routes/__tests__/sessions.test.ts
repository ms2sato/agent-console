import { ConversionPrepareService } from '../../services/conversion-prepare-service.js';
import { ConversionPrepareState } from '../../services/conversion-prepare-state.js';
import { ConversionPrepareFailedError } from '../../lib/errors.js';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { onApiError } from '../../lib/error-handler.js';
import { api } from '../api.js';
import type { AppBindings } from '../../app-context.js';
import { asAppContext } from '../../__tests__/test-utils.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import { SqliteUserRepository } from '../../repositories/sqlite-user-repository.js';
import { SessionManager, type ExecuteHookCommand, type RestartAllAgentWorkersResult } from '../../services/session-manager.js';
import type { RestartAllAgentsResponse } from '@agent-console/shared';
import * as v from 'valibot';
import * as fsPromises from 'fs/promises';
import * as gitModule from '../../lib/git.js';
import { DataIntegrityError } from '../../database/mappers.js';
import { PauseSessionResponseSchema, SessionResponseSchema } from '@agent-console/shared';
import { JsonSessionRepository } from '../../repositories/index.js';
import { TEST_AUTH_USER } from '../../__tests__/test-utils.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { serverConfig } from '../../lib/server-config.js';
import { RepositoryManager } from '../../services/repository-manager.js';
import { SqliteRepositoryRepository } from '../../repositories/index.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { ForbiddenError, SessionAlreadySharedError, SessionConversionConflictError, ValidationError } from '../../lib/errors.js';
import type { ConvertToSharedResult, SessionOwnershipConversionService } from '../../services/session-ownership-conversion-service.js';

// Type pin: the client's wire schema for POST /api/sessions/restart-all-agents must stay
// identical to what the route serializes (`c.json(result)` of the server-side interface,
// which is not importable from shared). Drift in either direction fails `tsc` with TS2344.
type Assert<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export type _RestartAllAgentsResponseMatchesServerResult = Assert<
  Equals<RestartAllAgentsResponse, RestartAllAgentWorkersResult>
>;

import type { FolderCheck } from '../../lib/folder-check.js';

const FS_ORIGINALS = { stat: fsPromises.stat, access: fsPromises.access };

type HookResult = Awaited<ReturnType<ExecuteHookCommand>>;

// Test config directory
const TEST_CONFIG_DIR = '/test/config';

// Create mock PTY factory
const ptyFactory = createMockPtyFactory(20000);

describe('Sessions API - Pause/Resume', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;
  let agentMgr: AgentManager;

  // Builds a SessionManager on the shared test deps; `extra` carries per-test
  // options such as an `executeHookCommand` and a repository with a pause command.
  async function buildSessionManager(
    extra: Partial<Parameters<typeof SessionManager.create>[0]> = {},
  ): Promise<SessionManager> {
    return SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository: new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`),
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
      ...extra,
    });
  }

  function buildApp(manager: SessionManager): Hono<AppBindings> {
    const hono = new Hono<AppBindings>();
    hono.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager: manager }));
      await next();
    });
    hono.onError(onApiError);
    hono.route('/api', api);
    return hono;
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

    agentMgr = await AgentManager.create(new SqliteAgentRepository(getDatabase()));

    sessionManager = await buildSessionManager();
    app = buildApp(sessionManager);
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  // ===========================================================================
  // POST /api/sessions/:id/pause
  // ===========================================================================

  describe('POST /api/sessions/:id/pause', () => {
    it('should return 400 for quick session (quick sessions cannot be paused)', async () => {
      // Create a quick session
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/pause`, {
        method: 'POST',
      });

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Quick sessions cannot be paused');
    });

    it('should return 404 for non-existent session', async () => {
      const res = await app.request('/api/sessions/non-existent-id/pause', {
        method: 'POST',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should successfully pause a worktree session', async () => {
      // Create a worktree session
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/pause`, {
        method: 'POST',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);

      // Session should no longer be in memory
      expect(sessionManager.getSession(session.id)).toBeUndefined();
    });

    it('should return 404 when trying to pause an already paused session', async () => {
      // Create and pause a worktree session
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // First pause should succeed
      const firstRes = await app.request(`/api/sessions/${session.id}/pause`, {
        method: 'POST',
      });
      expect(firstRes.status).toBe(200);

      // Second pause should return 404 (session not in memory)
      const secondRes = await app.request(`/api/sessions/${session.id}/pause`, {
        method: 'POST',
      });
      expect(secondRes.status).toBe(404);
    });
  });

  // ===========================================================================
  // Pause / resume command results on the wire
  // ===========================================================================

  describe('pause and resume command results', () => {
    async function createWorktreeSession() {
      return sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
    }

    it('pause returns the command result when a command ran', async () => {
      const session = await createWorktreeSession();
      spyOn(sessionManager, 'pauseSession').mockResolvedValue({
        paused: true,
        pauseCommandResult: { success: true, output: 'stopped\n' },
      });

      const res = await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = v.parse(PauseSessionResponseSchema, await res.json());
      expect(body.pauseCommandResult).toEqual({ success: true, output: 'stopped\n' });
    });

    it('pause reports a failed command in the body and still answers 200', async () => {
      const session = await createWorktreeSession();
      spyOn(sessionManager, 'pauseSession').mockResolvedValue({
        paused: true,
        pauseCommandResult: { success: false, error: 'Command exited with code 3' },
      });

      const res = await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = v.parse(PauseSessionResponseSchema, await res.json());
      expect(body.pauseCommandResult).toEqual({ success: false, error: 'Command exited with code 3' });
    });

    it('pause omits the result key when no command ran', async () => {
      const session = await createWorktreeSession();

      const res = await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });

      expect(res.status).toBe(200);
      const raw = await res.json();
      expect(raw).toEqual({ success: true });
      expect(Object.keys(v.parse(PauseSessionResponseSchema, raw))).toEqual(['success']);
    });

    describe('while a pause command is still running', () => {
      async function startHeldPause() {
        let resolveHook!: (result: HookResult) => void;
        const executeHookCommand = mock<ExecuteHookCommand>(
          () =>
            new Promise<HookResult>((resolve) => {
              resolveHook = resolve;
            }),
        );
        const heldManager = await buildSessionManager({
          repositoryEnvLookup: {
            getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo', pauseCommand: 'docker compose stop' }),
            getWorktreeIndexNumber: async () => 0,
          },
          executeHookCommand,
        });
        const heldApp = buildApp(heldManager);
        const session = await heldManager.createSession({
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });
        const first = heldApp.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });
        for (let i = 0; i < 400 && executeHookCommand.mock.calls.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(executeHookCommand).toHaveBeenCalledTimes(1);
        return { heldApp, session, first, executeHookCommand, resolveHook };
      }

      it('a second POST /:id/pause joins it: both answer 200 with the same result, the command runs once', async () => {
        const { heldApp, session, first, executeHookCommand, resolveHook } = await startHeldPause();

        const second = heldApp.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });
        resolveHook({ success: true, output: 'stopped\n' });
        const [firstRes, secondRes] = await Promise.all([first, second]);

        expect(firstRes.status).toBe(200);
        expect(secondRes.status).toBe(200);
        const firstBody = v.parse(PauseSessionResponseSchema, await firstRes.json());
        const secondBody = v.parse(PauseSessionResponseSchema, await secondRes.json());
        expect(firstBody.pauseCommandResult).toEqual({ success: true, output: 'stopped\n' });
        expect(secondBody).toEqual(firstBody);
        expect(executeHookCommand).toHaveBeenCalledTimes(1);
      });

      it('POST /:sessionId/workers is refused with 409 session_pausing', async () => {
        const { heldApp, session, first, resolveHook } = await startHeldPause();

        const res = await heldApp.request(`/api/sessions/${session.id}/workers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'terminal' }),
        });

        expect(res.status).toBe(409);
        const body = (await res.json()) as { code?: string };
        expect(body.code).toBe('session_pausing');
        resolveHook({ success: true });
        await first;
      });
    });

    it('resume returns the session with the command result when a command ran', async () => {
      const session = await createWorktreeSession();
      spyOn(sessionManager, 'resumeSession').mockResolvedValue({
        session,
        resumeCommandResult: { success: true, output: 'back\n' },
      });

      const res = await app.request(`/api/sessions/${session.id}/resume`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = v.parse(SessionResponseSchema, await res.json());
      expect(body.session.id).toBe(session.id);
      expect(body.resumeCommandResult).toEqual({ success: true, output: 'back\n' });
    });

    it('resume omits the result key when no command ran', async () => {
      const session = await createWorktreeSession();
      await sessionManager.pauseSession(session.id, 'user');

      const res = await app.request(`/api/sessions/${session.id}/resume`, { method: 'POST' });

      expect(res.status).toBe(200);
      const raw = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(raw)).toEqual(['session']);
      v.parse(SessionResponseSchema, raw);
    });
  });

  // ===========================================================================
  // POST /api/sessions/:id/resume when the session does not come back
  // ===========================================================================

  describe('resume that does not happen', () => {
    const REFUSAL = 'The value of extra contains a control character and cannot be used in the agent command.';

    async function createPausedSession(agentId = 'claude-code'): Promise<string> {
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId,
      });
      await sessionManager.pauseSession(session.id, 'user');
      return session.id;
    }

    async function expectStillPaused(sessionId: string): Promise<void> {
      expect(sessionManager.getSession(sessionId)).toBeUndefined();
      expect((await sessionManager.getAllPausedSessions()).map((s) => s.id)).toEqual([sessionId]);
    }

    const resume = (sessionId: string) => app.request(`/api/sessions/${sessionId}/resume`, { method: 'POST' });

    it('the pause route stores the pause as a person\'s', async () => {
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const spy = spyOn(sessionManager, 'pauseSession');
      try {
        const res = await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });

        expect(res.status).toBe(200);
        expect(spy.mock.calls[0]).toEqual([session.id, 'user']);
      } finally {
        spy.mockRestore();
      }
    });

    it('answers a refused agent command with the status and body that creating a session gives', async () => {
      // The refused value is in the continue template only, so creation succeeds.
      const resumeRefused = await agentMgr.registerAgent({
        name: 'refused-on-continue',
        commandTemplate: 'run {{prompt}}',
        continueTemplate: 'run {{extra:a\tb}}',
      });
      const createRefused = await agentMgr.registerAgent({
        name: 'refused-on-create',
        commandTemplate: 'run {{extra:a\tb}} {{prompt}}',
      });
      const sessionId = await createPausedSession(resumeRefused.id);

      const created = await app.request('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'quick', locationPath: '/test/path', agentId: createRefused.id }),
      });
      const res = await resume(sessionId);

      const body = await res.json();
      expect(body).toEqual({ error: REFUSAL });
      expect(body).toEqual(await created.json());
      expect(res.status).toBe(created.status);
      await expectStillPaused(sessionId);
    });

    it('answers 500 session_start_failed when the terminal cannot start', async () => {
      const sessionId = await createPausedSession();
      ptyFactory.spawn.mockImplementationOnce(() => {
        throw new Error('spawn failed at /secret/path');
      });

      const res = await resume(sessionId);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'The session could not be started. See the server log.',
        code: 'session_start_failed',
      });
      await expectStillPaused(sessionId);
    });

    it('answers 409 session_busy while another operation holds the session', async () => {
      const sessionId = await createPausedSession();
      expect(sessionManager.acquireSessionLifecycleLock(sessionId)).toBe(true);

      const res = await resume(sessionId);

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Another operation on this session is in progress. Try again shortly.',
        code: 'session_busy',
      });
      await expectStillPaused(sessionId);
    });

    it('still answers 404 for an id with no session', async () => {
      const res = await resume('non-existent-id');

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Session not found' });
    });
  });

  // ===========================================================================
  // DELETE /api/sessions/:id (End Session)
  // ===========================================================================

  describe('DELETE /api/sessions/:id', () => {
    it('answers 409 with a retry message while a conversion holds the session', async () => {
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature',
        agentId: 'claude-code',
      });
      expect(sessionManager.acquireSessionLifecycleLock(session.id)).toBe(true);

      const res = await app.request(`/api/sessions/${session.id}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.text()).toContain('retry the deletion');
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('should end a live worktree session', async () => {
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(sessionManager.getSession(session.id)).toBeUndefined();
    });

    it('should end a paused session, which exists only in persistence', async () => {
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const pauseRes = await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' });
      expect(pauseRes.status).toBe(200);

      const res = await app.request(`/api/sessions/${session.id}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(await sessionManager.getSessionRepository().findById(session.id)).toBeNull();
    });

    it('should return 404 when no live or persisted session exists', async () => {
      const res = await app.request('/api/sessions/non-existent-id', { method: 'DELETE' });

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /api/sessions/:id/invalid', () => {
    const DIR = '/test/path';
    let registered: RepositoryManager;
    let restores: Array<() => void>;

    beforeEach(async () => {
      restores = [];
      const repositoryRepository = new SqliteRepositoryRepository(getDatabase());
      await repositoryRepository.save({
        id: 'repo-1',
        name: 'test-repo',
        path: '/test/repo',
        createdAt: '2024-01-01T00:00:00.000Z',
        orchestratorSessionIds: [],
        clonedSourceRepoPath: null,
      });
      registered = await RepositoryManager.create({ repository: repositoryRepository, jobQueue: testJobQueue });
      app = buildInvalidApp();
      const branches = spyOn(gitModule, 'listLocalBranchesOrThrow').mockResolvedValue(['main', 'feature']);
      restores.push(() => branches.mockRestore());
    });

    afterEach(() => {
      for (const restore of restores) restore();
    });

    function buildInvalidApp(): Hono<AppBindings> {
      const hono = new Hono<AppBindings>();
      hono.use('*', async (c, next) => {
        c.set('appContext', asAppContext({ sessionManager, repositoryManager: registered }));
        await next();
      });
      hono.onError(onApiError);
      hono.route('/api', api);
      return hono;
    }

    async function seed(locationPath: string, branch: string): Promise<string> {
      const id = `invalid-${branch}`;
      await sessionManager.getSessionRepository().save({
        id,
        type: 'worktree',
        locationPath,
        repositoryId: 'repo-1',
        worktreeId: branch,
        workers: [],
        serverPid: process.pid,
        createdAt: '2024-01-01T00:00:00.000Z',
      });
      return id;
    }

    function failFs(method: 'stat' | 'access', failingPath: string): void {
      expect(fsPromises[method]).toBe(FS_ORIGINALS[method]);
      const original = FS_ORIGINALS[method] as (...args: unknown[]) => Promise<never>;
      const spy = spyOn(fsPromises, method).mockImplementation((async (...args: unknown[]) => {
        if (args[0] === failingPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return original(...args);
      }) as never);
      restores.push(() => {
        spy.mockRestore();
        expect(fsPromises[method]).toBe(FS_ORIGINALS[method]);
      });
    }

    async function expectRefused(id: string): Promise<void> {
      const res = await app.request(`/api/sessions/${id}/invalid`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      expect(await res.text()).toContain('This session is not invalid. Use the normal delete.');
    }

    async function expectStillThere(id: string): Promise<void> {
      expect(await sessionManager.getSessionRepository().findById(id)).not.toBeNull();
    }

    beforeEach(async () => {
      await fsPromises.mkdir(`${DIR}/.git`, { recursive: true });
    });

    it('answers 409 for a valid session and keeps it', async () => {
      const id = await seed(DIR, 'feature');

      await expectRefused(id);
      await expectStillThere(id);
    });

    it('answers 409 for a branch-only finding and keeps the session', async () => {
      const id = await seed(DIR, 'gone');

      await expectRefused(id);
      await expectStillThere(id);
    });

    it('answers 409 when the directory check could not run', async () => {
      const id = await seed(DIR, 'feature');
      failFs('stat', DIR);

      await expectRefused(id);
      await expectStillThere(id);
    });

    it('answers 409 when the .git check could not run', async () => {
      const id = await seed(DIR, 'feature');
      failFs('access', `${DIR}/.git`);

      await expectRefused(id);
      await expectStillThere(id);
    });

    it('answers 409 for a row that cannot be read', async () => {
      const find = spyOn(sessionManager.getSessionRepository(), 'findById').mockRejectedValue(
        new DataIntegrityError('session', 'unreadable', 'type'),
      );
      restores.push(() => find.mockRestore());

      await expectRefused('unreadable');
    });

    it('deletes a session whose directory is gone', async () => {
      const id = await seed('/test/removed', 'feature');

      const res = await app.request(`/api/sessions/${id}/invalid`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(await sessionManager.getSessionRepository().findById(id)).toBeNull();
    });

    it('answers 404 for an unknown id', async () => {
      const res = await app.request('/api/sessions/non-existent-id/invalid', { method: 'DELETE' });

      expect(res.status).toBe(404);
    });
  });

  // ===========================================================================
  // POST /api/sessions/:id/resume
  // ===========================================================================

  describe('PATCH /api/sessions/:id while a resume command is still running', () => {
    it('answers 409 with the busy text', async () => {
      let finish!: (result: HookResult) => void;
      const executeHookCommand = mock<ExecuteHookCommand>(
        () =>
          new Promise<HookResult>((resolve) => {
            finish = resolve;
          }),
      );
      const heldManager = await buildSessionManager({
        repositoryEnvLookup: {
          getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo', resumeCommand: 'docker compose start' }),
          getWorktreeIndexNumber: async () => 0,
        },
        executeHookCommand,
      });
      const heldApp = buildApp(heldManager);
      const session = await heldManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await heldManager.pauseSession(session.id, 'user');
      const resuming = heldApp.request(`/api/sessions/${session.id}/resume`, { method: 'POST' });
      for (let i = 0; i < 400 && executeHookCommand.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(executeHookCommand).toHaveBeenCalledTimes(1);

      const res = await heldApp.request(`/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'new title' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: `Session ${session.id} is busy with another request: a resume is in progress. Try again once it finishes.`,
      });
      finish({ success: true });
      expect((await resuming).status).toBe(200);
    });
  });

  describe('POST /api/sessions/:id/resume', () => {
    it('should return 404 for non-existent session', async () => {
      const res = await app.request('/api/sessions/non-existent-id/resume', {
        method: 'POST',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should successfully resume a paused session', async () => {
      // Create and pause a worktree session
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const sessionId = session.id;

      await sessionManager.pauseSession(sessionId, 'user');

      // Verify session is not in memory
      expect(sessionManager.getSession(sessionId)).toBeUndefined();

      // Resume the session
      const res = await app.request(`/api/sessions/${sessionId}/resume`, {
        method: 'POST',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as { session: { id: string; type: string } };
      expect(body.session).toBeDefined();
      expect(body.session.id).toBe(sessionId);
      expect(body.session.type).toBe('worktree');

      // Session should be back in memory
      expect(sessionManager.getSession(sessionId)).toBeDefined();
    });

    it('should return session when resuming an already active session (idempotent)', async () => {
      // Create a worktree session (already active)
      const session = await sessionManager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Resume should return the active session
      const res = await app.request(`/api/sessions/${session.id}/resume`, {
        method: 'POST',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as { session: { id: string } };
      expect(body.session.id).toBe(session.id);
    });

    for (const [folder, code, message] of [
      [
        { outcome: 'missing' },
        'session_folder_missing',
        "This session's folder was not found. Put it back, then resume again.",
      ],
      [
        { outcome: 'unknown', code: 'EACCES' },
        'session_folder_unreadable',
        "This session's folder could not be read (EACCES). Fix the access, then resume again.",
      ],
    ] as const) {
      it(`should return 409 with code=${code} and leave the session paused`, async () => {
        let current: FolderCheck = { outcome: 'ok' };
        const manager = await buildSessionManager({ checkFolder: async () => current });
        const session = await manager.createSession({
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });
        await manager.pauseSession(session.id, 'user');
        const before = await manager.getSessionRepository().findById(session.id);
        current = folder;

        const res = await buildApp(manager).request(`/api/sessions/${session.id}/resume`, { method: 'POST' });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: message, code });
        expect(await manager.getSessionRepository().findById(session.id)).toEqual(before);
        expect(manager.getSession(session.id)).toBeUndefined();
      });
    }

    it('should return 409 with code=session_orphaned when session is orphaned', async () => {
      // Seed an orphaned persisted session directly — no in-memory entry.
      const repo = sessionManager.getSessionRepository();
      await repo.save({
        id: 'orphan-resume-target',
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        serverPid: null,
        pausedAt: '2024-01-01T01:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        recoveryState: 'orphaned',
        orphanedAt: 1700000000000,
        orphanedReason: 'path_resolution_failed',
      });

      const res = await app.request('/api/sessions/orphan-resume-target/resume', {
        method: 'POST',
      });

      expect(res.status).toBe(409);

      const body = (await res.json()) as { error: string; code?: string };
      expect(body.code).toBe('session_orphaned');
      // Message must identify the session so operators can diagnose.
      expect(body.error).toContain('orphan-resume-target');
    });
  });

  // ===========================================================================
  // POST /api/sessions/restart-all-agents
  // ===========================================================================

  describe('POST /api/sessions/restart-all-agents', () => {
    it('should restart all agent workers and return summary', async () => {
      // Create two sessions with agent workers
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

      const res = await app.request('/api/sessions/restart-all-agents', {
        method: 'POST',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        restarted: number;
        failed: number;
        skipped: number;
        results: unknown[];
      };
      expect(body.restarted).toBe(2);
      expect(body.failed).toBe(0);
      expect(body.skipped).toBe(0);
      expect(body.results).toHaveLength(2);
    });

    it('should return empty results when no sessions exist', async () => {
      const res = await app.request('/api/sessions/restart-all-agents', {
        method: 'POST',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        restarted: number;
        failed: number;
        skipped: number;
        results: unknown[];
      };
      expect(body.restarted).toBe(0);
      expect(body.failed).toBe(0);
      expect(body.skipped).toBe(0);
      expect(body.results).toHaveLength(0);
    });

    it('scopes the call to the authenticated caller via { kind: "operableBy", userId }', async () => {
      const restartAllAgentWorkersSpy = spyOn(sessionManager, 'restartAllAgentWorkers');

      const res = await app.request('/api/sessions/restart-all-agents', {
        method: 'POST',
      });

      expect(res.status).toBe(200);
      expect(restartAllAgentWorkersSpy).toHaveBeenCalledTimes(1);
      expect(restartAllAgentWorkersSpy).toHaveBeenCalledWith({ kind: 'operableBy', userId: TEST_AUTH_USER.id });
    });
  });
});

// ===========================================================================
// POST /api/sessions — repository_not_found mapping
// ===========================================================================
//
// The `RepositoryNotFoundError` carries `code: 'repository_not_found'` and a
// 404 status. This test exercises the full request → handler → error-handler
// pipeline so that any future change to either the route or the global error
// formatter will surface immediately.
// TODO: extract common setup into createTestApp helper; see PR #638 review
describe('Sessions API - POST /api/sessions (repository_not_found)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      // The session-create route validates the requested locationPath via
      // `validateSessionPath`, which calls `realpath` on the (mocked) fs.
      // The path must resolve, otherwise the route fails with 400 before
      // reaching the repository lookup we want to exercise here.
      ['/test/path/.keep']: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      // Repository lookup never resolves any id — every worktree-session create
      // must therefore fail fast with RepositoryNotFoundError.
      repositoryLookup: repositoryLookupFromSlug(async () => undefined),
      repositoryEnvLookup: {
        getRepositoryInfo: () => undefined,
        getWorktreeIndexNumber: async () => 0,
      },
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  it('returns 404 with code=repository_not_found when the repository id is unknown', async () => {
    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'unknown-repo-id',
        worktreeId: 'main',
        agentId: 'claude-code',
      }),
    });

    expect(res.status).toBe(404);

    const body = (await res.json()) as { error: string; code?: string };
    expect(body.code).toBe('repository_not_found');
    // Message must mention the missing repository so operators can diagnose.
    expect(body.error).toContain('Repository not found');
    expect(body.error).toContain('unknown-repo-id');

    // No row may have been persisted as a side-effect.
    const persisted = await sessionManager.getSessionRepository().findAll();
    expect(persisted).toEqual([]);
  });
});

// ===========================================================================
// POST /api/sessions — embeddedAgentId pre-validation (Issue #1060)
// ===========================================================================
//
// Mirrors POST /api/repositories/:id/worktrees' pre-validation (see
// worktrees.test.ts "Issue #1038 embedded-agent selection"): a dangling
// embeddedAgentId must be rejected with a 400 before any async side effect
// (session creation) runs.
describe('Sessions API - POST /api/sessions (embeddedAgentId pre-validation)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ['/test/path/.keep']: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
      mcpTokenRegistry: new McpTokenRegistry(),
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({
        sessionManager,
        // Widened (agent-surface migration) so the pre-validation check
        // (`agentDirectory.get('embedded', ...)`) can be exercised without a
        // real EmbeddedAgentManager. `get` always returns undefined so any
        // embeddedAgentId in this describe block is "dangling".
        agentDirectory: new AgentDirectory({
          terminal: { kind: 'terminal', list: () => [], get: () => undefined, findByName: () => [] },
          embedded: { kind: 'embedded', list: () => [], get: () => undefined, findByName: () => [] },
        }),
      }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  it('returns 400 when embeddedAgentId references an unknown embedded agent', async () => {
    const createSessionSpy = spyOn(sessionManager, 'createSession');

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        embeddedAgentId: 'dangling-embedded-agent',
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Embedded agent not found: dangling-embedded-agent');

    // The pre-validation must short-circuit before sessionManager.createSession
    // is ever invoked -- no async side effect (session insertion, worker
    // creation) may have run.
    expect(createSessionSpy).not.toHaveBeenCalled();

    // No row may have been persisted as a side-effect.
    const persisted = await sessionManager.getSessionRepository().findAll();
    expect(persisted).toEqual([]);
  });
});

// ===========================================================================
// GET /api/sessions/:id — orphaned sessions surface recoveryState
// ===========================================================================
//
// Per docs/design/session-data-path.md §"Orphaned recovery state", an
// orphaned session is intentionally NOT hidden from clients — it is exposed
// with `recoveryState: 'orphaned'` so the UI can offer recovery actions.
// This route-level test guards against accidental filtering at the API
// boundary. The session is seeded directly into the persistence layer (no
// in-memory active session) and the route must surface it via the persisted
// fallback in `GET /api/sessions/:id`.
describe('Sessions API - GET /api/sessions/:id (orphaned visibility)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;
  let sessionRepository: JsonSessionRepository;

  beforeEach(async () => {
    await closeDatabase();

    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));

    sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  it('returns the orphaned session with recoveryState=orphaned', async () => {
    // Seed the persistence layer directly (no in-memory session). serverPid
    // is null so the row is treated as paused/persisted-only.
    await sessionRepository.save({
      id: 'orphan-session-1',
      type: 'worktree',
      locationPath: '/some/missing/path',
      repositoryId: 'gone-repo',
      worktreeId: 'main',
      serverPid: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      workers: [],
      recoveryState: 'orphaned',
      orphanedAt: 1700000000000,
      orphanedReason: 'migration_unresolved_repository',
    });

    const res = await app.request('/api/sessions/orphan-session-1', {
      method: 'GET',
    });

    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      session: {
        id: string;
        recoveryState: 'healthy' | 'orphaned';
      };
    };
    expect(body.session.id).toBe('orphan-session-1');
    expect(body.session.recoveryState).toBe('orphaned');
  });
});

// ===========================================================================
// POST /api/sessions — `shared: true` flag handling
// ===========================================================================
//
// Release 2 (docs/design/shared-orchestrator-session.md §"Shared-Account Set
// and Per-Repository Binding (DB-backed)"): a shared session is bound per
// repository, and a quick session has no repository to bind against. So
// `body.shared === true` on POST /api/sessions is ALWAYS rejected, regardless
// of whether the shared-account set is empty, non-empty, or fully
// resolvable -- unlike the removed Release 1 behavior where an enabled
// registry allowed quick-session sharing.
//
// Boundary cases (per .claude/rules/design-principles.md "Specify boundary
// values"):
//   - `shared` field absent              → personal session (createdBy = authUser, initiatedBy undefined).
//   - `shared: false`                    → personal session (same as absent).
//   - `shared: true` + empty account set → 400 ValidationError (unconditional).
//   - `shared: true` + non-empty, resolvable account set → 400 ValidationError
//     (same rejection -- proves the rejection does not depend on registry state).
//   - `shared: 'string'`                 → 400 from schema validation.
describe('Sessions API - POST /api/sessions (shared sessions)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;
  let sharedAccountRegistry: SharedAccountRegistry;

  async function setupCommon(opts: { sharedEnabled: boolean }): Promise<void> {
    await closeDatabase();
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ['/test/path/.keep']: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));
    const userRepository = new SqliteUserRepository(db);

    // Insert the test auth user so FK constraints (sessions.created_by → users.id) hold.
    await db
      .insertInto('users')
      .values({
        id: TEST_AUTH_USER.id,
        os_uid: null,
        username: TEST_AUTH_USER.username,
        home_dir: TEST_AUTH_USER.homeDir,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();

    if (opts.sharedEnabled) {
      sharedAccountRegistry = await SharedAccountRegistry.createFromDb({
        sharedAccountRepository: {
          list: async () => [{ userId: 'shared-user-id', username: 'shared-user', createdAt: '2024-01-01T00:00:00.000Z', createdBy: null }],
          register: async () => {},
          unregister: async () => true,
          countBoundRepositories: async () => 0,
          countSessions: async () => 0,
        },
        userRepository,
        lookupOsUser: async () => ({ uid: 5050, homeDir: '/home/shared-user' }),
      });
    } else {
      sharedAccountRegistry = SharedAccountRegistry.createDisabled();
    }

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, TEST_AUTH_USER),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager, sharedAccountRegistry }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  }

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  it('omitted shared field → personal session (createdBy = authUser, initiatedBy undefined)', async () => {
    await setupCommon({ sharedEnabled: false });

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: { id: string; createdBy?: string; initiatedBy?: string } };
    expect(body.session.createdBy).toBe(TEST_AUTH_USER.id);
    expect(body.session.initiatedBy).toBeUndefined();

    const persisted = await sessionManager.getSessionRepository().findById(body.session.id);
    expect(persisted!.createdBy).toBe(TEST_AUTH_USER.id);
    expect(persisted!.initiatedBy).toBeUndefined();
  });

  it('shared:false → personal session (same as omitted)', async () => {
    await setupCommon({ sharedEnabled: true });

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        shared: false,
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: { id: string; createdBy?: string; initiatedBy?: string } };
    expect(body.session.createdBy).toBe(TEST_AUTH_USER.id);
    expect(body.session.initiatedBy).toBeUndefined();
  });

  it('shared:true + empty account set → 400 ValidationError (unconditional rejection)', async () => {
    await setupCommon({ sharedEnabled: false });

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        shared: true,
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Quick sessions cannot be shared');
  });

  it('shared:true + non-empty, resolvable account set → still 400 (rejection does not depend on registry state)', async () => {
    await setupCommon({ sharedEnabled: true });

    // Prove the rejection is unconditional, not state-dependent: the
    // shared-account set is non-empty and fully resolvable here, yet a quick
    // session must still be rejected because a binding is a repository
    // property and a quick session has no repository to bind against.
    expect(sharedAccountRegistry.isEnabled()).toBe(true);

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        shared: true,
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Quick sessions cannot be shared');
  });

  it('shared:"string" → 400 from schema validation (boolean expected)', async () => {
    await setupCommon({ sharedEnabled: true });

    const res = await app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        shared: 'yes', // wrong type
      }),
    });

    expect(res.status).toBe(400);
  });
});

// ===========================================================================
// PUT /api/sessions/:id/memo (Issue #1569)
//
// Ownership: the authenticated user must be the session owner, or the
// session must be a shared session. Modeled on the "shared sessions" describe
// block above -- reuses its exact SharedAccountRegistry.create/.createDisabled
// + asAppContext + real SessionManager scaffolding rather than re-deriving it.
// ===========================================================================
describe('Sessions API - PUT /api/sessions/:id/memo (Issue #1569)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;
  let sharedAccountRegistry: SharedAccountRegistry;
  let broadcasts: Array<{ type: string; [key: string]: unknown }>;

  async function setupCommon(opts: { sharedEnabled: boolean }): Promise<void> {
    await closeDatabase();
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ['/test/path/.keep']: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));
    const userRepository = new SqliteUserRepository(db);

    // Insert the test auth user so FK constraints (sessions.created_by → users.id) hold.
    await db
      .insertInto('users')
      .values({
        id: TEST_AUTH_USER.id,
        os_uid: null,
        username: TEST_AUTH_USER.username,
        home_dir: TEST_AUTH_USER.homeDir,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();

    if (opts.sharedEnabled) {
      sharedAccountRegistry = await SharedAccountRegistry.createFromDb({
        sharedAccountRepository: {
          list: async () => [{ userId: 'shared-user-id', username: 'shared-user', createdAt: '2024-01-01T00:00:00.000Z', createdBy: null }],
          register: async () => {},
          unregister: async () => true,
          countBoundRepositories: async () => 0,
          countSessions: async () => 0,
        },
        userRepository,
        lookupOsUser: async () => ({ uid: 5051, homeDir: '/home/shared-user' }),
      });
    } else {
      sharedAccountRegistry = SharedAccountRegistry.createDisabled();
    }

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, TEST_AUTH_USER),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });

    broadcasts = [];
    const broadcastToApp = (msg: { type: string; [key: string]: unknown }): void => {
      broadcasts.push(msg);
    };

    // Mirrors websocket/routes.ts's production onMemoUpdated -> broadcastToApp
    // wiring, which this isolated route test does not otherwise set up
    // (SessionManager.create() alone does not register lifecycle callbacks).
    sessionManager.setSessionLifecycleCallbacks({
      onMemoUpdated: (sessionId, content) => {
        broadcastToApp({ type: 'memo-updated', sessionId, content });
      },
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager, sharedAccountRegistry, broadcastToApp }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  }

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  async function createQuickSession(createdBy: string): Promise<string> {
    const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path' }, { createdBy });
    return session.id;
  }

  it('single-user: 200 happy path -- PUT with non-empty content, then GET returns the same content', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const putRes = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '# Notes' }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ content: '# Notes' });

    const getRes = await app.request(`/api/sessions/${sessionId}/memo`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ content: '# Notes' });
  });

  it('404 for an unknown session id', async () => {
    await setupCommon({ sharedEnabled: false });

    const res = await app.request('/api/sessions/does-not-exist/memo', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(res.status).toBe(404);
  });

  it('single-user: 400 over the MemoService size cap, surfacing the service message', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const oversized = 'x'.repeat(256 * 1024 + 1);
    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: oversized }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('exceeds maximum size');
  });

  it('single-user: 500 (not 400) when writeMemo fails for a reason other than the size cap', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const writeMemoSpy = spyOn(sessionManager, 'writeMemo').mockRejectedValue(
      new Error('EACCES: permission denied'),
    );
    try {
      const res = await app.request(`/api/sessions/${sessionId}/memo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'some content' }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).not.toContain('exceeds maximum size');
    } finally {
      writeMemoSpy.mockRestore();
    }
  });

  it('single-user: whitespace-only content deletes the memo (200, content: null) -- subsequent GET also returns null', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);
    // Write something first so there's a file for the delete path to remove.
    await sessionManager.writeMemo(sessionId, 'existing content');

    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '   ' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: null });

    const getRes = await app.request(`/api/sessions/${sessionId}/memo`);
    expect(await getRes.json()).toEqual({ content: null });
  });

  it('multi-user non-owner: 403 when sharedAccountRegistry is disabled and the session createdBy differs from authUser', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession('someone-else-id');

    // The ownership check is gated on AUTH_MODE === 'multi-user' (Issue
    // #1569 R5 fix); set it explicitly so this test actually exercises the
    // scenario its name describes, rather than relying on whatever mode
    // happens to be active by default (single-user, which would skip the
    // check entirely and return 200).
    //
    // epic #1636 Phase 5 PR-2: the route's inline isOwner/isSharedSession
    // check was extracted to `assertCanOperateSession` (session-access.ts,
    // its own dedicated unit tests live in session-access.test.ts). This
    // route-level test still exercises the extracted helper through the
    // route, confirming the refactor preserved this endpoint's behavior.
    const originalAuthMode = serverConfig.AUTH_MODE;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
    try {
      const res = await app.request(`/api/sessions/${sessionId}/memo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'hi' }),
      });
      expect(res.status).toBe(403);
    } finally {
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    }
  });

  it('multi-user owner: 200 when session createdBy === authUser.id (normal case, mode stated explicitly)', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'owner content' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: 'owner content' });
  });

  it('multi-user shared: 200 for a shared session even though authUser.id differs from the shared account id', async () => {
    await setupCommon({ sharedEnabled: true });
    expect(sharedAccountRegistry.isEnabled()).toBe(true);
    const sharedUserId = 'shared-user-id';
    const sessionId = await createQuickSession(sharedUserId);

    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'shared content' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: 'shared content' });
  });

  // The check below only runs under AUTH_MODE === 'multi-user'
  // (route-level fix for the regression these two tests guard: the check
  // used to run unconditionally, so a legacy/ownerless session -- createdBy
  // undefined, e.g. a row persisted before this column existed -- 403'd its
  // own single-user owner). `serverConfig` is a plain (non-frozen) object
  // despite its `as const` TS typing, so a direct property mutation is a
  // real runtime override, not a no-op -- the route reads
  // `serverConfig.AUTH_MODE` live inside the handler on every request.
  it('single-user mode: createdBy undefined (legacy/ownerless session) -> 200 despite not matching authUser.id', async () => {
    await setupCommon({ sharedEnabled: false });
    const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path' });
    expect(session.createdBy).toBeUndefined();

    const originalAuthMode = serverConfig.AUTH_MODE;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'none';
    try {
      const res = await app.request(`/api/sessions/${session.id}/memo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'legacy session content' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ content: 'legacy session content' });
    } finally {
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    }
  });

  it('multi-user, createdBy undefined (legacy/ownerless session), not shared -> 403 (legacy row stays protected in multi-user mode)', async () => {
    await setupCommon({ sharedEnabled: false });
    const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path' });
    expect(session.createdBy).toBeUndefined();

    const originalAuthMode = serverConfig.AUTH_MODE;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
    try {
      const res = await app.request(`/api/sessions/${session.id}/memo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'hi' }),
      });
      expect(res.status).toBe(403);
    } finally {
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    }
  });

  it('fires the memo-updated broadcast with the written content on a successful PUT', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'broadcast me' }),
    });
    expect(res.status).toBe(200);

    const memoUpdated = broadcasts.filter((m) => m.type === 'memo-updated');
    expect(memoUpdated).toHaveLength(1);
    expect(memoUpdated[0]).toMatchObject({ sessionId, content: 'broadcast me' });
  });

  it('fires the memo-updated broadcast with content: "" (wire deletion signal, not null) on the delete-on-empty path', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);
    await sessionManager.writeMemo(sessionId, 'to be deleted');
    broadcasts.length = 0; // Only interested in the delete trigger below.

    const res = await app.request(`/api/sessions/${sessionId}/memo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: null });

    const memoUpdated = broadcasts.filter((m) => m.type === 'memo-updated');
    expect(memoUpdated).toHaveLength(1);
    expect(memoUpdated[0]).toMatchObject({ sessionId, content: '' });
  });
});

// ===========================================================================
// GET /api/sessions/:sessionId/branches (Issue #870)
//
// The route resolves the session's effective spawn user (via
// `resolveSpawnUsername(session.createdBy, userRepository)`) and threads it
// into `worktreeService.listBranches` so multi-user mode runs the git
// invocations as the OS user that owns the worktree. For shared sessions
// the spawn user is the shared account, NOT the authenticated viewer --
// using the viewer's identity would reintroduce dubious-ownership /
// missing-credential failures (CodeRabbit review on PR #874).
// ===========================================================================
describe('Sessions API - GET /api/sessions/:sessionId/branches', () => {
  let app: Hono<AppBindings>;
  const mockSessionManager = {
    getSession: mock((_id: string) => undefined as any),
  };
  type BranchesResult = { local: string[]; remote: string[]; defaultBranch: string | null };
  const mockWorktreeService = {
    listBranches: mock<
      (repoPath: string, requestUsername?: string | null) => Promise<BranchesResult>
    >(() => Promise.resolve({ local: [], remote: [], defaultBranch: null })),
  };
  // Minimal UserRepository stub: returns a user when findById is called with
  // an id we registered. Lets us drive resolveSpawnUsername deterministically
  // without spinning up a sqlite repo.
  const mockUserRepository: any = {
    findById: mock<(id: string) => Promise<{ id: string; username: string; homeDir: string } | null>>(
      () => Promise.resolve(null),
    ),
  };

  beforeEach(() => {
    mockSessionManager.getSession.mockReset();
    mockWorktreeService.listBranches.mockReset();
    mockWorktreeService.listBranches.mockImplementation(() =>
      Promise.resolve({ local: [], remote: [], defaultBranch: null }),
    );
    mockUserRepository.findById.mockReset();
    mockUserRepository.findById.mockImplementation(() => Promise.resolve(null));

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set(
        'appContext',
        asAppContext({
          sessionManager: mockSessionManager as any,
          worktreeService: mockWorktreeService as any,
          userRepository: mockUserRepository,
        }),
      );
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  it('forwards the session spawn username (resolved via createdBy) to worktreeService.listBranches', async () => {
    mockSessionManager.getSession.mockReturnValueOnce({
      id: 'session1',
      locationPath: '/worktree/wt-001-aaaa',
      createdBy: 'shared-account-id',
    });
    mockUserRepository.findById.mockImplementationOnce((id: string) =>
      id === 'shared-account-id'
        ? Promise.resolve({ id, username: 'sharedacct', homeDir: '/home/sharedacct' })
        : Promise.resolve(null),
    );
    mockWorktreeService.listBranches.mockImplementationOnce(() =>
      Promise.resolve({ local: ['main'], remote: ['origin/main'], defaultBranch: 'main' }),
    );

    const res = await app.request('/api/sessions/session1/branches');
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      local: string[];
      remote: string[];
      defaultBranch: string | null;
    };
    expect(body.local).toEqual(['main']);
    expect(body.remote).toEqual(['origin/main']);
    expect(body.defaultBranch).toBe('main');

    expect(mockWorktreeService.listBranches).toHaveBeenCalledTimes(1);
    const [locationPath, requestUsername] = mockWorktreeService.listBranches.mock.calls[0];
    expect(locationPath).toBe('/worktree/wt-001-aaaa');
    // Critical: the shared-account spawn user, NOT the authenticated viewer.
    expect(requestUsername).toBe('sharedacct');
  });

  it('returns 404 when the session does not exist', async () => {
    mockSessionManager.getSession.mockReturnValueOnce(undefined);

    const res = await app.request('/api/sessions/missing/branches');
    expect(res.status).toBe(404);
    expect(mockWorktreeService.listBranches).toHaveBeenCalledTimes(0);
  });
});

// ===========================================================================
// GET /api/sessions/:sessionId/pr-link (Issue #885)
//
// The route MUST thread `authUser.username` into the `fetchPullRequestUrl`
// service so `gh pr view` runs as the requesting OS user under multi-user
// mode. In single-user mode the value is still forwarded; the underlying
// `runAsUser` bypasses elevation. This test guards the wiring.
// ===========================================================================
describe('Sessions API - GET /api/sessions/:sessionId/pr-link (Issue #885)', () => {
  let app: Hono<AppBindings>;
  const mockSessionManager = {
    getSession: mock((_id: string) => undefined as any),
  };
  const mockFetchPullRequestUrl = mock(
    async (_branch: string, _cwd: string, _requestUsername: string | null) =>
      null as string | null,
  );

  beforeEach(() => {
    mockSessionManager.getSession.mockReset();
    mockFetchPullRequestUrl.mockReset();
    mockFetchPullRequestUrl.mockImplementation(async () => 'https://github.com/owner/repo/pull/42');

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set(
        'appContext',
        asAppContext({
          sessionManager: mockSessionManager as any,
          fetchPullRequestUrl: mockFetchPullRequestUrl,
        }),
      );
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  it('forwards authUser.username to fetchPullRequestUrl as 3rd positional arg', async () => {
    mockSessionManager.getSession.mockReturnValueOnce({
      id: 'session1',
      type: 'worktree',
      worktreeId: 'feature-branch',
      locationPath: '/worktree/wt-001',
    });

    const res = await app.request('/api/sessions/session1/pr-link');
    expect(res.status).toBe(200);

    const body = (await res.json()) as { prUrl: string | null; branchName: string };
    expect(body.prUrl).toBe('https://github.com/owner/repo/pull/42');
    expect(body.branchName).toBe('feature-branch');

    expect(mockFetchPullRequestUrl).toHaveBeenCalledTimes(1);
    const [branch, cwd, requestUsername] = mockFetchPullRequestUrl.mock.calls[0];
    expect(branch).toBe('feature-branch');
    expect(cwd).toBe('/worktree/wt-001');
    // The default SingleUserMode used by asAppContext is constructed with
    // TEST_AUTH_USER (username='testuser'), so the route MUST forward
    // 'testuser' as the 3rd positional arg.
    expect(requestUsername).toBe('testuser');
  });

  it('returns 404 when the session does not exist', async () => {
    mockSessionManager.getSession.mockReturnValueOnce(undefined);

    const res = await app.request('/api/sessions/missing/pr-link');
    expect(res.status).toBe(404);
    expect(mockFetchPullRequestUrl).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// POST/DELETE /api/sessions/:id/orchestrator-designation (Issue #1643 PR-2)
//
// Ownership mirrors PUT /api/sessions/:id/memo above: the check only runs
// when AUTH_MODE === 'multi-user'. Uses a real RepositoryManager backed by
// SqliteRepositoryRepository (same db as SessionManager) so the flag's
// persisted state can be asserted directly, mirroring
// api-repository-slack-integration.test.ts's RepositoryManager.create()
// pattern.
// ===========================================================================
describe('Sessions API - POST/DELETE /api/sessions/:id/orchestrator-designation (Issue #1643 PR-2)', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let repositoryManager: RepositoryManager;
  let testJobQueue: JobQueue;
  let sharedAccountRegistry: SharedAccountRegistry;
  const testRepoPath = '/test/repo-path';
  const testRepositoryId = 'repo-1';

  async function setupCommon(opts: { sharedEnabled: boolean }): Promise<void> {
    await closeDatabase();
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      ['/test/path/.keep']: '',
      [`${testRepoPath}/.git/HEAD`]: 'ref: refs/heads/main',
      [`${testRepoPath}/.git/config`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    await initializeDatabase(':memory:');

    testJobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(testJobQueue, new WorkerOutputFileManager());

    resetProcessMock();
    mockProcess.markAlive(process.pid);

    ptyFactory.reset();

    const db = getDatabase();
    const agentMgr = await AgentManager.create(new SqliteAgentRepository(db));
    const userRepository = new SqliteUserRepository(db);

    // Insert the test auth user so FK constraints (sessions.created_by → users.id) hold.
    await db
      .insertInto('users')
      .values({
        id: TEST_AUTH_USER.id,
        os_uid: null,
        username: TEST_AUTH_USER.username,
        home_dir: TEST_AUTH_USER.homeDir,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();

    if (opts.sharedEnabled) {
      sharedAccountRegistry = await SharedAccountRegistry.createFromDb({
        sharedAccountRepository: {
          list: async () => [{ userId: 'shared-user-id', username: 'shared-user', createdAt: '2024-01-01T00:00:00.000Z', createdBy: null }],
          register: async () => {},
          unregister: async () => true,
          countBoundRepositories: async () => 0,
          countSessions: async () => 0,
        },
        userRepository,
        lookupOsUser: async () => ({ uid: 5052, homeDir: '/home/shared-user' }),
      });
    } else {
      sharedAccountRegistry = SharedAccountRegistry.createDisabled();
    }

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, TEST_AUTH_USER),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });

    // Pre-populate the test repository before initializing RepositoryManager
    // -- it loads repositories at initialization and caches them in memory.
    const repositoryRepository = new SqliteRepositoryRepository(db);
    await repositoryRepository.save({
      id: testRepositoryId,
      name: 'test-repo',
      path: testRepoPath,
      createdAt: new Date().toISOString(),
      orchestratorSessionIds: [],
      clonedSourceRepoPath: null,
    });
    repositoryManager = await RepositoryManager.create({
      repository: repositoryRepository,
      jobQueue: testJobQueue,
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager, repositoryManager, sharedAccountRegistry }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  }

  afterEach(async () => {
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  async function createWorktreeSession(createdBy: string): Promise<string> {
    const session = await sessionManager.createSession(
      {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: testRepositoryId,
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      },
      { createdBy },
    );

    // Sessions in this describe block are persisted via JsonSessionRepository
    // (not the sqlite `sessions` table), but
    // `repository_orchestrator_sessions.session_id` carries a real
    // `REFERENCES sessions(id)` FK (migration v41). Insert a matching row so
    // a session created here can legally become (or already be) the FK
    // target -- mirrors the minimal insert shape used by
    // database/__tests__/migration.test.ts's v41 tests.
    // `created_by` is left null: the route's ownership check reads from the
    // in-memory JsonSessionRepository-backed session object, not this row.
    await getDatabase()
      .insertInto('sessions')
      .values({
        id: session.id,
        type: 'worktree',
        location_path: '/test/path',
        server_pid: null,
        initial_prompt: null,
        title: null,
        repository_id: testRepositoryId,
        worktree_id: 'feature-branch',
      })
      .execute();

    return session.id;
  }

  async function createQuickSession(createdBy: string): Promise<string> {
    const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path' }, { createdBy });
    return session.id;
  }

  it('POST: happy path adds this session to the set (200, repository row updated)', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);

    const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repositoryId: testRepositoryId, orchestratorSessionIds: [sessionId] });

    const repo = repositoryManager.getRepository(testRepositoryId);
    expect(repo?.orchestratorSessionIds).toEqual([sessionId]);
  });

  it('POST: is idempotent -- a second POST from the same session returns 200 with the same (unchanged) set', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);
    await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, { method: 'POST' });

    const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repositoryId: testRepositoryId, orchestratorSessionIds: [sessionId] });
  });

  it('POST: two sessions both adding themselves results in a set containing both', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionA = await createWorktreeSession(TEST_AUTH_USER.id);
    const sessionB = await createWorktreeSession(TEST_AUTH_USER.id);

    await app.request(`/api/sessions/${sessionA}/orchestrator-designation`, { method: 'POST' });
    const res = await app.request(`/api/sessions/${sessionB}/orchestrator-designation`, { method: 'POST' });

    // Set membership only -- exact `created_at ASC, session_id ASC` order
    // is pinned precisely (with explicit, distinct `created_at` values) by
    // `sqlite-repository-repository.test.ts`'s ordering tests. Two real
    // consecutive calls here can legitimately land the same millisecond
    // `created_at`, at which point the tiebreak is session_id (a random
    // UUID), so asserting a specific array order would be flaky.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { repositoryId: string; orchestratorSessionIds: string[] };
    expect(body.repositoryId).toBe(testRepositoryId);
    expect(new Set(body.orchestratorSessionIds)).toEqual(new Set([sessionA, sessionB]));

    const repo = repositoryManager.getRepository(testRepositoryId);
    expect(new Set(repo?.orchestratorSessionIds)).toEqual(new Set([sessionA, sessionB]));
  });

  it('DELETE: happy path removes this session from the set (removed: true), leaving other designations intact', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionA = await createWorktreeSession(TEST_AUTH_USER.id);
    const sessionB = await createWorktreeSession(TEST_AUTH_USER.id);
    await repositoryManager.addOrchestratorSession(testRepositoryId, sessionA);
    await repositoryManager.addOrchestratorSession(testRepositoryId, sessionB);

    const res = await app.request(`/api/sessions/${sessionA}/orchestrator-designation`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repositoryId: testRepositoryId, removed: true, orchestratorSessionIds: [sessionB] });

    const repo = repositoryManager.getRepository(testRepositoryId);
    expect(repo?.orchestratorSessionIds).toEqual([sessionB]);
  });

  it('DELETE: removing a session that is not designated is idempotent (removed: false), other designations untouched', async () => {
    await setupCommon({ sharedEnabled: false });
    const holderSessionId = await createWorktreeSession(TEST_AUTH_USER.id);
    const notDesignatedSessionId = await createWorktreeSession(TEST_AUTH_USER.id);
    await repositoryManager.addOrchestratorSession(testRepositoryId, holderSessionId);

    const res = await app.request(`/api/sessions/${notDesignatedSessionId}/orchestrator-designation`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repositoryId: testRepositoryId,
      removed: false,
      orchestratorSessionIds: [holderSessionId],
    });

    // The set must still contain the original holder -- untouched by the
    // no-op remove attempt.
    const repo = repositoryManager.getRepository(testRepositoryId);
    expect(repo?.orchestratorSessionIds).toEqual([holderSessionId]);
  });

  it('POST: 400 for a session with no repositoryId (quick session)', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
      method: 'POST',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('worktree session');
  });

  it('DELETE: 400 for a session with no repositoryId (quick session)', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createQuickSession(TEST_AUTH_USER.id);

    const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('worktree session');
  });

  it('POST: 404 for an unknown session id', async () => {
    await setupCommon({ sharedEnabled: false });

    const res = await app.request('/api/sessions/does-not-exist/orchestrator-designation', {
      method: 'POST',
    });
    expect(res.status).toBe(404);
  });

  it('DELETE: 404 for an unknown session id', async () => {
    await setupCommon({ sharedEnabled: false });

    const res = await app.request('/api/sessions/does-not-exist/orchestrator-designation', {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
  });

  // epic #1636 Phase 5 PR-2: the route's inline isOwner/isSharedSession check
  // was extracted to `assertCanOperateSession` (session-access.ts, its own
  // dedicated unit tests live in session-access.test.ts). This route-level
  // test still exercises the extracted helper through the route, confirming
  // the refactor preserved this endpoint's behavior.
  it('POST: multi-user non-owner, non-shared -> 403', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createWorktreeSession('someone-else-id');

    const originalAuthMode = serverConfig.AUTH_MODE;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
    try {
      const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
        method: 'POST',
      });
      expect(res.status).toBe(403);
    } finally {
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    }
  });

  // Same extraction note as the POST case above.
  it('DELETE: multi-user non-owner, non-shared -> 403', async () => {
    await setupCommon({ sharedEnabled: false });
    const sessionId = await createWorktreeSession('someone-else-id');

    const originalAuthMode = serverConfig.AUTH_MODE;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
    try {
      const res = await app.request(`/api/sessions/${sessionId}/orchestrator-designation`, {
        method: 'DELETE',
      });
      expect(res.status).toBe(403);
    } finally {
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    }
  });
});


describe('Sessions API - POST /api/sessions/:id/convert-to-shared (Issue #2384)', () => {
  type Convert = SessionOwnershipConversionService['convert'];

  // The service is a class with private state, so a structural stub is bridged once, here:
  // `Pick` keeps `convert` checked against the real signature.
  function stubConversionService(convert: Convert): SessionOwnershipConversionService {
    const stub: Pick<SessionOwnershipConversionService, 'convert'> = { convert };
    return stub as SessionOwnershipConversionService;
  }

  function buildApp(convert: Convert): Hono<AppBindings> {
    const app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set(
        'appContext',
        asAppContext({ sessionOwnershipConversionService: stubConversionService(convert) }),
      );
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
    return app;
  }

  const report = {
    cancelledWakeups: [],
    cancelledWakeupsRestored: false as const,
    movedArtifactIds: ['a1'],
    movedBookmarkIds: [],
    artifactsWithoutFile: [],
    handoffWorkerId: 'w1',
  };

  it('passes the session id and the authenticated user to the service and returns 200 with the result', async () => {
    const convert = mock<Convert>(async (): Promise<ConvertToSharedResult> => ({
      outcome: 'converted',
      session: { id: 'session-9' } as never,
      ...report,
    }));
    const res = await buildApp(convert).request('/api/sessions/session-9/convert-to-shared', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert).toHaveBeenCalledWith('session-9', { id: TEST_AUTH_USER.id, username: TEST_AUTH_USER.username });
    const body = (await res.json()) as Record<string, unknown> & { message: string };
    expect(body.outcome).toBe('converted');
    expect(body.movedArtifactIds).toEqual(['a1']);
    expect(body.cancelledWakeupsRestored).toBe(false);
  });

  it('a conversion that did not happen is 500 and the body says what state the session is in', async () => {
    const convert = mock<Convert>(async (): Promise<ConvertToSharedResult> => ({
      outcome: 'rolled-back-paused',
      message: 'Ownership was reverted, but the session could not be resumed and is paused. Cancelled conditional wakeups were not restored.',
      ...report,
    }));
    const res = await buildApp(convert).request('/api/sessions/session-9/convert-to-shared', { method: 'POST' });

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown> & { message: string };
    expect(body.outcome).toBe('rolled-back-paused');
    expect(body.message).toContain('paused');
    expect(body.message).toContain('not restored');
  });

  it.each([
    ['400 from a failed check', new ValidationError('no shared account'), 400, undefined],
    ['403 for a caller who is not the owner', new ForbiddenError('Only the session owner'), 403, undefined],
    ['409 with its own code for an already shared session', new SessionAlreadySharedError('session-9'), 409, 'session_already_shared'],
    ['409 with its own code for a lost race', new SessionConversionConflictError('session-9'), 409, 'session_conversion_conflict'],
  ])('maps %s', async (_label, error, status, code) => {
    const app = buildApp(async () => {
      throw error;
    });
    const res = await app.request('/api/sessions/session-9/convert-to-shared', { method: 'POST' });
    expect(res.status).toBe(status);
    const body = (await res.json()) as Record<string, unknown> & { message: string };
    expect(body.code).toBe(code);
  });

  it('is 400 with the exact message when the service refuses because the session still has conditional wakeups (Issue #2393)', async () => {
    const app = buildApp(async () => {
      throw new ValidationError('This session has 2 conditional wakeup(s). Delete them before converting.');
    });
    const res = await app.request('/api/sessions/session-9/convert-to-shared', { method: 'POST' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown> & { error: string };
    expect(body.error).toBe('This session has 2 conditional wakeup(s). Delete them before converting.');
  });
});

describe('Sessions API - the conversion prepare step routes', () => {
  function buildApp(service: Pick<ConversionPrepareService, 'prepare' | 'remind' | 'cancel'>): Hono<AppBindings> {
    const app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      // The service is a class with private state; `Pick` keeps the stub checked against its signatures.
      c.set('appContext', asAppContext({ conversionPrepareService: service as ConversionPrepareService }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
    return app;
  }

  it('passes the session id and the authenticated user to prepare, remind and cancel', async () => {
    const prepare = mock<ConversionPrepareService['prepare']>(async () => ({ prepareForConversion: null }));
    const cancel = mock<ConversionPrepareService['cancel']>(async () => ({ prepareForConversion: null }));
    const remind = mock<ConversionPrepareService['remind']>(async () => ({ prepareForConversion: null }));
    const app = buildApp({ prepare, remind, cancel });
    const user = { id: TEST_AUTH_USER.id, username: TEST_AUTH_USER.username };

    for (const [method, suffix, called] of [['POST', '', prepare], ['POST', '/remind', remind], ['DELETE', '', cancel]] as const) {
      const res = await app.request(`/api/sessions/session-9/convert-to-shared/prepare${suffix}`, { method });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ prepareForConversion: null });
      expect(called).toHaveBeenCalledWith('session-9', user);
    }
  });

  it('answers a failed prepare with 409, its code and the reason', async () => {
    const app = buildApp({
      prepare: async () => {
        throw new ConversionPrepareFailedError('PTY write rejected');
      },
      remind: async () => ({ prepareForConversion: null }),
      cancel: async () => ({ prepareForConversion: null }),
    });

    const res = await app.request('/api/sessions/session-9/convert-to-shared/prepare', { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'PTY write rejected', code: 'conversion_prepare_failed' });
  });
});

describe('Sessions API - the prepare step after the prepared worker was deleted', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
  });

  afterEach(async () => {
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
  });

  it('answers a reminder with "no prepare is in progress" and shows no entry on the session', async () => {
    const jobQueue = new JobQueue(getDatabase(), { concurrency: 1 });
    registerJobHandlers(jobQueue, new WorkerOutputFileManager());
    const sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository: new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`),
      jobQueue,
      agentManager: await AgentManager.create(new SqliteAgentRepository(getDatabase())),
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });
    try {
      const state: ConversionPrepareState = new ConversionPrepareState({
        countWakeups: () => 0,
        countProcesses: () => 0,
        broadcastSession: (sessionId) => sessionManager.broadcastSession(sessionId),
        findTerminalWorker: () => null,
        isEmbeddedWorkerServing: () => false,
      });
      sessionManager.setConversionPrepare(state);
      const sent: string[] = [];
      const conversionPrepareService = new ConversionPrepareService({
        state,
        conversion: {
          checkPreparable: async () => ({ recipientWorkerId: null }),
          authorizeOwner: async (sessionId) => ({ id: sessionId, type: 'quick', locationPath: '/test/path' }),
        },
        isSessionLive: (sessionId) => sessionManager.getSession(sessionId) !== undefined,
        holds: { storesNotifications: () => false },
        acquireLifecycleLock: (sessionId) => sessionManager.acquireSessionLifecycleLock(sessionId, 'prepare'),
        releaseLifecycleLock: (sessionId) => sessionManager.releaseSessionLifecycleLock(sessionId),
        sendAgentMessage: (_sessionId, workerId) => {
          sent.push(workerId);
          return { stored: Promise.resolve(), discard: async () => {} };
        },
      });
      const app = new Hono<AppBindings>();
      app.use('*', async (c, next) => {
        c.set('appContext', asAppContext({ sessionManager, conversionPrepareService }));
        await next();
      });
      app.onError(onApiError);
      app.route('/api', api);

      const session = await sessionManager.createSession({ type: 'quick', locationPath: '/test/path', agentId: CLAUDE_CODE_AGENT_ID });
      const workerId = session.workers.find((w) => w.type === 'agent')!.id;
      state.begin(session.id, workerId);
      state.publish(session.id);

      const deleted = await app.request(`/api/sessions/${session.id}/workers/${workerId}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);

      const reminded = await app.request(`/api/sessions/${session.id}/convert-to-shared/prepare/remind`, {
        method: 'POST',
      });
      const fetched = await app.request(`/api/sessions/${session.id}`);
      const shown = v.parse(SessionResponseSchema, await fetched.json());

      expect({
        status: reminded.status,
        body: await reminded.json(),
        sent,
        prepareForConversion: shown.session.prepareForConversion,
      }).toEqual({
        status: 409,
        body: { error: 'no prepare is in progress', code: 'conversion_prepare_failed' },
        sent: [],
        prepareForConversion: null,
      });
    } finally {
      await jobQueue.stop();
    }
  });
});
