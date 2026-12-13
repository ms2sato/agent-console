import { describe, it, expect, beforeEach, afterEach, spyOn, mock, type Mock } from 'bun:test';
import * as os from 'os';
import { join as pathJoin } from 'path';
import { Hono } from 'hono';
import { onApiError } from '../../lib/error-handler.js';
import { resolveUploadDir } from '../../lib/message-upload-dir.js';
import { api } from '../api.js';
import type { AppBindings } from '../../app-context.js';
import { asAppContext } from '../../__tests__/test-utils.js';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager } from '../../services/agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SingleUserMode } from '../../services/user-mode.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { registerJobHandlers } from '../../jobs/handlers.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SessionManager } from '../../services/session-manager.js';
import type { WorkerManager } from '../../services/worker-manager.js';
import { JsonSessionRepository } from '../../repositories/index.js';
import { MAX_MESSAGE_FILES, MAX_TOTAL_FILE_SIZE, MAX_IMAGE_ATTACHMENT_BYTES } from '@agent-console/shared';
import type { Worker as SharedWorker } from '@agent-console/shared';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { AgentDirectory } from '../../services/agent-directory.js';
import { isMultiUserAuthMode, type SpawnAsUserFn, type SpawnAsUserOpts } from '../../services/privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import { GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE } from '../../services/embedded-agent-worker-service.js';
import { serverConfig } from '../../lib/server-config.js';
import { rootLogger } from '../../lib/logger.js';
import { ConversionHoldRefusedError } from '../../services/conversion-trust-hold.js';
import type { McpPermissionScope } from '../../lib/mcp-server-permissions.js';
import { repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';

// Config dir is memfs-only; uploads target a per-uid /tmp dir by spec (see #821).
// memfs hooks fs/promises so the route's mkdir lands in memfs, which we then
// inspect for the requested mode via memfs's `vol.statSync`. (Bun.write is
// native and would land on real disk, but its parent-dir auto-creation uses
// the default mode and would shadow the route's mkdir mode contract — so we
// do not rely on real-disk stat for the mode assertion.)
const TEST_CONFIG_DIR = '/test/config';

const ptyFactory = createMockPtyFactory(20000);

/**
 * Fake spawnAsUser for the embedded-agent loop subprocess (Issue #1260
 * PR-2), needed because POST /:sessionId/messages now activates a
 * deactivated embedded-agent target as part of delivery. Mirrors
 * `makeFakeEmbeddedAgentDelegateSpawn` in `mcp/__tests__/mcp-server.test.ts`.
 * Single-shot (one spawn per fake instance). Reset in `beforeEach`.
 */
function makeFakeEmbeddedSpawn(): {
  fn: SpawnAsUserFn;
  captured: SpawnAsUserOpts[];
  stdinWrites: string[];
  pushStdout: (s: string) => void;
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

  const stdin: FakeFileSink = {
    write: (chunk: string | Uint8Array) => {
      stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      return 0;
    },
    end: () => 0,
    flush: () => 0,
  };

  const subprocess: FakeSubprocess = { pid: 6543, exited, stdin, stdout, stderr, kill: () => {} };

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
    pushStdout: (s: string) => stdoutCtrl.enqueue(new TextEncoder().encode(s)),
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
 * Reaches `SessionManager`'s private `sessions` map so a test can simulate a
 * shared session by mutating an internal session's `createdBy` after
 * creation. There is no public setter for this (only `createSession`'s
 * `context.createdBy`, which is fixed at creation time), so this bracket
 * access to a TS `private` (not `#private`) field is the only observable.
 */
function getSessionsForTest(manager: SessionManager) {
  return manager['sessions'];
}

describe('Workers API', () => {
  let app: Hono<AppBindings>;
  let sessionManager: SessionManager;
  let testJobQueue: JobQueue;
  // Issue #1260 PR-2: embedded-agent loop subprocess fake, see
  // `makeFakeEmbeddedSpawn` above. Fresh instance each test.
  let fakeEmbeddedSpawn: ReturnType<typeof makeFakeEmbeddedSpawn>;
  // epic #1636 Phase 5 PR-2: MCP server permission repository fakes.
  let mcpUpsert: Mock<
    (params: { scope: McpPermissionScope; serverName: string; configHash: string; decision: 'allow' | 'deny'; decidedBy: string }) => Promise<{
      id: string;
      scope: McpPermissionScope;
      serverName: string;
      configHash: string;
      decision: 'allow' | 'deny';
      decidedBy: string;
      createdAt: string;
      decidedAt: string;
    }>
  >;
  let mcpListByScope: ReturnType<typeof mock>;

  beforeEach(async () => {
    await closeDatabase();

    resetGitMocks();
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

    const sessionRepository = new JsonSessionRepository(`${TEST_CONFIG_DIR}/sessions.json`);

    fakeEmbeddedSpawn = makeFakeEmbeddedSpawn();
    mcpListByScope = mock(async () => []);
    mcpUpsert = mock(async (params: { scope: McpPermissionScope; serverName: string; configHash: string; decision: 'allow' | 'deny'; decidedBy: string }) => ({
      id: `perm-${params.serverName}`,
      ...params,
      createdAt: '2024-01-01T00:00:00.000Z',
      decidedAt: '2024-01-01T00:00:00.000Z',
    }));

    sessionManager = await SessionManager.create({
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      sessionRepository,
      jobQueue: testJobQueue,
      agentManager: agentMgr,
      mcpTokenRegistry: new McpTokenRegistry(),
      mcpServerPermissionRepository: { listByScope: mcpListByScope as never, upsert: mcpUpsert as never },
      spawnAsUserFn: fakeEmbeddedSpawn.fn,
      // Resolve 'agent-def-1' (openai-api) and 'sdk-def-1' (claude-sdk, epic
      // #1636 Phase 5 PR-2's MCP-permissions route tests); any other
      // embeddedAgentId is dangling and createWorker rejects it (surfaced as
      // 400 by the route error handler).
      embeddedAgentManager: {
        getEmbeddedAgent: (id: string) => {
          if (id === 'agent-def-1') {
            return {
              id: 'agent-def-1',
              name: 'Test Embedded',
              engine: 'openai-api' as const,
              provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
              isBuiltIn: false,
              createdBy: 'test-user-id',
              createdAt: '2024-01-01T00:00:00.000Z',
              updatedAt: '2024-01-01T00:00:00.000Z',
            };
          }
          if (id === 'sdk-def-1') {
            return {
              id: 'sdk-def-1',
              name: 'Claude',
              engine: 'claude-sdk' as const,
              provider: { model: 'claude-sonnet-5' },
              isBuiltIn: true,
              createdBy: 'test-user-id',
              createdAt: '2024-01-01T00:00:00.000Z',
              updatedAt: '2024-01-01T00:00:00.000Z',
            };
          }
          return undefined;
        },
      },
      repositoryLookup: repositoryLookupFromSlug(async () => 'test-repo'),
      repositoryEnvLookup: {
        getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 0,
      },
    });

    // Route-level appContext.agentDirectory needs both surfaces at
    // construction (compile-time exhaustiveness gate). The workers.ts route
    // only calls `.get('terminal', ...)`, so the embedded surface is a
    // minimal stub -- this route never exercises embedded-agent lookups
    // through agentDirectory (embedded-agent existence is validated deeper,
    // in worker-lifecycle-manager.ts via the embeddedAgentManager above).
    const emptyEmbeddedSurface = {
      kind: 'embedded' as const,
      list: () => [],
      get: () => undefined,
      findByName: () => [],
    };
    const agentDirectory = new AgentDirectory({ terminal: agentMgr, embedded: emptyEmbeddedSurface });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager, agentManager: agentMgr, agentDirectory }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
  });

  afterEach(async () => {
    // Issue #1260 PR-2: deactivate any embedded-agent worker the /messages
    // route activated during the test so the fake subprocess's `exited`
    // await / stdout reader don't outlive the test.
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
    await testJobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    resetProcessMock();
    // Note: per-uid upload dir under os.tmpdir() is intentionally NOT cleaned
    // up here — the production design relies on OS-level /tmp reapers
    // (systemd-tmpfiles / tmpwatch / reboot) and the path is shared across
    // every test run for this uid. See #821.
  });

  // ===========================================================================
  // GET /api/sessions/:sessionId/workers
  // ===========================================================================

  describe('GET /api/sessions/:sessionId/workers', () => {
    it('should return 404 for non-existent session', async () => {
      const res = await app.request('/api/sessions/non-existent-id/workers', {
        method: 'GET',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should return empty worker list for a new session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'GET',
      });

      expect(res.status).toBe(200);

      const body = (await res.json()) as { workers: unknown[] };
      expect(body.workers).toBeArray();
    });
  });

  // ===========================================================================
  // POST /api/sessions/:sessionId/messages — Security-critical
  // ===========================================================================

  describe('POST /api/sessions/:sessionId/messages', () => {
    it('should return 404 when sending to non-existent session', async () => {
      const formData = new FormData();
      formData.append('toWorkerId', 'some-worker-id');
      formData.append('content', 'hello');

      const res = await app.request('/api/sessions/non-existent-id/messages', {
        method: 'POST',
        body: formData,
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should return 400 when message has no content and no files', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Need a real worker ID for toWorkerId validation
      const formData = new FormData();
      formData.append('toWorkerId', 'some-worker-id');
      formData.append('content', '');

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('content or at least one file');
    });

    it('should return 400 when too many files are attached', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const formData = new FormData();
      formData.append('toWorkerId', 'some-worker-id');
      formData.append('content', 'hello');

      // Attach more than MAX_MESSAGE_FILES
      for (let i = 0; i < MAX_MESSAGE_FILES + 1; i++) {
        const file = new File(['content'], `file-${i}.txt`, { type: 'text/plain' });
        formData.append('files', file);
      }

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Too many files');
    });

    it('should return 400 when total file size exceeds limit', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const formData = new FormData();
      formData.append('toWorkerId', 'some-worker-id');
      formData.append('content', 'hello');

      // Create a file that exceeds MAX_TOTAL_FILE_SIZE
      const largeContent = new Uint8Array(MAX_TOTAL_FILE_SIZE + 1);
      const file = new File([largeContent], 'large-file.bin', { type: 'application/octet-stream' });
      formData.append('files', file);

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Total file size exceeds limit');
    });

    it('should return 400 when an image attachment exceeds the per-image cap, without writing it to disk (Issue #1571)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Spy on Bun.write, same pattern as the "save uploaded files" test
      // below -- proves nothing reached disk when validation rejects first.
      const writtenPaths: string[] = [];
      const originalBunWrite = Bun.write;
      Bun.write = ((dest: unknown, input: unknown, options?: unknown) => {
        if (typeof dest === 'string') {
          writtenPaths.push(dest);
        }
        return originalBunWrite(
          dest as Parameters<typeof originalBunWrite>[0],
          input as Parameters<typeof originalBunWrite>[1],
          options as Parameters<typeof originalBunWrite>[2],
        );
      }) as typeof Bun.write;

      try {
        const formData = new FormData();
        formData.append('toWorkerId', 'some-worker-id');
        formData.append('content', 'hello');

        // Stays under MAX_TOTAL_FILE_SIZE (10 MiB) but over MAX_IMAGE_ATTACHMENT_BYTES (5 MiB),
        // so only the new per-image check can be the cause of rejection.
        const oversizedImage = new Uint8Array(MAX_IMAGE_ATTACHMENT_BYTES + 1);
        const file = new File([oversizedImage], 'large-image.png', { type: 'image/png' });
        formData.append('files', file);

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain('Image attachment exceeds');
        expect(body.error).toContain('large-image.png');

        expect(writtenPaths.length).toBe(0);
      } finally {
        Bun.write = originalBunWrite;
      }
    });

    it('should NOT reject a non-image file of the same over-cap size (governed only by MAX_TOTAL_FILE_SIZE, Issue #1571)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const formData = new FormData();
      formData.append('toWorkerId', worker!.id);
      formData.append('content', 'hello');

      // Same size as the rejected image above, but not an image mime type --
      // still under MAX_TOTAL_FILE_SIZE, so this must succeed.
      const oversizedNonImage = new Uint8Array(MAX_IMAGE_ATTACHMENT_BYTES + 1);
      const file = new File([oversizedNonImage], 'large-file.bin', { type: 'application/octet-stream' });
      formData.append('files', file);

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      expect(res.status).toBe(201);
    });

    // Issue #830 removed the in-process readiness cache; ensureUploadDir() now
    // mkdir+lstat-verifies on every upload, so the order of tests within this
    // describe block no longer matters.
    it('should save uploaded files under /tmp/agent-console-uploads-<uid>/ with mode 0700 (#821)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      // Spy on Bun.write to capture the actual file path the route writes to.
      // Bun.write is a native API and is not trapped by the memfs fs/promises
      // mock, so a path-based assertion via the spy is the cleanest cross-check
      // for the destination path.
      const writtenPaths: string[] = [];
      const originalBunWrite = Bun.write;
      Bun.write = ((dest: unknown, input: unknown, options?: unknown) => {
        if (typeof dest === 'string') {
          writtenPaths.push(dest);
        }
        return originalBunWrite(
          dest as Parameters<typeof originalBunWrite>[0],
          input as Parameters<typeof originalBunWrite>[1],
          options as Parameters<typeof originalBunWrite>[2],
        );
      }) as typeof Bun.write;

      try {
        const formData = new FormData();
        formData.append('toWorkerId', worker!.id);
        formData.append('content', 'msg');
        formData.append('files', new File(['data'], 'test.txt', { type: 'text/plain' }));

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });
        expect(res.status).toBe(201);

        expect(writtenPaths.length).toBeGreaterThan(0);

        const expectedUploadDir = resolveUploadDir();
        const hostSharedLegacy = pathJoin(os.tmpdir(), 'agent-console-uploads');
        for (const filePath of writtenPaths) {
          // Path scoping: per-uid dir under os.tmpdir(), never the host-shared
          // legacy bare dir.
          expect(filePath.startsWith(expectedUploadDir + '/')).toBe(true);
          expect(filePath === hostSharedLegacy).toBe(false);
          expect(filePath.startsWith(hostSharedLegacy + '/')).toBe(false);
        }

        // Verify mode 0700 on the upload directory via memfs's vol — the
        // route's `mkdir(..., { mode: 0o700 })` is intercepted by memfs and
        // recorded with mode preserved.
        const { vol } = await import('memfs');
        const stat = vol.statSync(expectedUploadDir);
        // mode includes the file-type bits; mask to perm bits only.
        const perm = (stat.mode & 0o777).toString(8);
        expect(perm).toBe('700');
      } finally {
        Bun.write = originalBunWrite;
      }
    });

    // TOCTOU defense (security review HIGH, #821 follow-up): a pre-created
    // symlink at the upload-dir path would silently slip past
    // `mkdir(..., { mode: 0o700 })`, so the route must lstat after mkdir and
    // reject the symlink before any Bun.write touches real disk.
    it('should reject a pre-existing symlink at the upload directory path (#821 TOCTOU defense)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const expectedUploadDir = resolveUploadDir();

      const { vol } = await import('memfs');
      // The earlier mode-0700 test may have created the dir; remove it before
      // symlinking. Either way we end up with a symlink at the path.
      try {
        vol.rmdirSync(expectedUploadDir);
      } catch {
        // ignore: not present
      }
      // The symlink's parent directory must exist in memfs for symlinkSync to
      // succeed. The OS tmpdir is real, but memfs is a separate volume.
      vol.mkdirSync(os.tmpdir(), { recursive: true });
      // The symlink target must also exist in memfs.
      vol.symlinkSync(TEST_CONFIG_DIR, expectedUploadDir);

      // Count Bun.write calls to assert the route rejected BEFORE any write —
      // without this, a generic Bun.write failure (e.g. ENOENT) could pass an
      // any-5xx assertion and the test would not actually exercise the lstat
      // verification path.
      const writtenPaths: string[] = [];
      const originalBunWrite = Bun.write;
      Bun.write = ((dest: unknown) => {
        if (typeof dest === 'string') {
          writtenPaths.push(dest);
        }
        // Return a rejected promise so that if verification fails to block
        // the write, the route still surfaces a 5xx but our paths-count
        // assertion exposes the bypass.
        return Promise.reject(new Error('Bun.write must not be called'));
      }) as typeof Bun.write;

      try {
        const formData = new FormData();
        formData.append('toWorkerId', worker!.id);
        formData.append('content', 'msg');
        formData.append('files', new File(['data'], 'test.txt', { type: 'text/plain' }));

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });

        // Production code rejects with a thrown Error; the global error
        // handler maps unhandled errors to 5xx.
        expect(res.status).toBeGreaterThanOrEqual(500);
        // The TOCTOU guard rejects before any file is written. Without the
        // guard, Bun.write would be invoked once per attached file.
        expect(writtenPaths).toEqual([]);
      } finally {
        Bun.write = originalBunWrite;
        try {
          vol.unlinkSync(expectedUploadDir);
        } catch {
          // ignore
        }
      }
    });

    // TOCTOU defense (security review HIGH, #821 follow-up): a pre-existing
    // dir with a wider mode (e.g. 0o777) lets other users on the same host
    // read buffered upload contents. mkdir is a no-op when the path exists,
    // so the route must lstat-verify the actual mode.
    it('should reject a pre-existing upload directory with the wrong mode (#821 TOCTOU defense)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const expectedUploadDir = resolveUploadDir();

      const { vol } = await import('memfs');
      try {
        vol.rmdirSync(expectedUploadDir);
      } catch {
        // ignore
      }
      // Pre-create with world-writable mode. mkdir(..., {mode: 0o700}) is a
      // POSIX no-op for an existing dir, so the mode stays 0o777.
      vol.mkdirSync(os.tmpdir(), { recursive: true });
      vol.mkdirSync(expectedUploadDir, { recursive: true, mode: 0o777 });

      const writtenPaths: string[] = [];
      const originalBunWrite = Bun.write;
      Bun.write = ((dest: unknown) => {
        if (typeof dest === 'string') {
          writtenPaths.push(dest);
        }
        return Promise.reject(new Error('Bun.write must not be called'));
      }) as typeof Bun.write;

      try {
        const formData = new FormData();
        formData.append('toWorkerId', worker!.id);
        formData.append('content', 'msg');
        formData.append('files', new File(['data'], 'test.txt', { type: 'text/plain' }));

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });

        expect(res.status).toBeGreaterThanOrEqual(500);
        // The TOCTOU guard rejects before any file is written.
        expect(writtenPaths).toEqual([]);
      } finally {
        Bun.write = originalBunWrite;
        try {
          vol.rmdirSync(expectedUploadDir);
        } catch {
          // ignore
        }
      }
    });

    // Issue #830 follow-up: the regression test for Bun's JS-layer mode
    // stripping (which causes fs.mkdir({ mode: 0o2750 }) to issue
    // mkdirat(..., 0750)) lives in workers-upload-dir-real-fs.test.ts —
    // a separate file that does NOT import the memfs hook. mock.module is
    // process-global and irreversible in bun:test (see testing.md
    // "Module-Level Mocking" anti-pattern), so the only way to exercise
    // the real Bun fs binding is via a sibling test file with no memfs
    // hook AND via Bun.spawn-based shell probes that bypass fs/promises
    // altogether.
    //
    // The memfs-based multi-user test that previously lived here passed
    // for the wrong reason: memfs's mkdir honours the mode arg literally,
    // including special bits, so the Bun JS-layer setgid stripping was
    // never exercised and the production bug shipped to a real Ubuntu
    // host.

    // Issue #830: the in-process readiness cache was removed so that a long-
    // running multi-user deployment recovers if /tmp is reaped by
    // systemd-tmpfiles during uptime. After a successful upload, remove the
    // directory and verify the next upload re-creates it (no stale-cache
    // short-circuit).
    it('should re-create the upload directory if it is reaped during runtime (#830)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const expectedUploadDir = resolveUploadDir();

      const { vol } = await import('memfs');

      const originalBunWrite = Bun.write;
      Bun.write = ((dest: unknown, input: unknown, options?: unknown) => {
        return originalBunWrite(
          dest as Parameters<typeof originalBunWrite>[0],
          input as Parameters<typeof originalBunWrite>[1],
          options as Parameters<typeof originalBunWrite>[2],
        );
      }) as typeof Bun.write;

      try {
        // First upload — creates the directory.
        const firstForm = new FormData();
        firstForm.append('toWorkerId', worker!.id);
        firstForm.append('content', 'first');
        firstForm.append('files', new File(['a'], 'first.txt', { type: 'text/plain' }));
        const first = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: firstForm,
        });
        expect(first.status).toBe(201);

        // Simulate systemd-tmpfiles reaping /tmp under us.
        // Remove file children first so rmdirSync succeeds.
        const entries = vol.readdirSync(expectedUploadDir);
        for (const entry of entries) {
          vol.unlinkSync(pathJoin(expectedUploadDir, String(entry)));
        }
        vol.rmdirSync(expectedUploadDir);
        // Confirm the dir is actually gone before the second upload.
        let removed = false;
        try {
          vol.statSync(expectedUploadDir);
        } catch {
          removed = true;
        }
        expect(removed).toBe(true);

        // Second upload — must re-create the directory (no stale cache).
        const secondForm = new FormData();
        secondForm.append('toWorkerId', worker!.id);
        secondForm.append('content', 'second');
        secondForm.append('files', new File(['b'], 'second.txt', { type: 'text/plain' }));
        const second = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: secondForm,
        });
        expect(second.status).toBe(201);

        // The directory must exist again.
        const stat = vol.statSync(expectedUploadDir);
        expect(stat.isDirectory()).toBe(true);
      } finally {
        Bun.write = originalBunWrite;
      }
    });

    it('should sanitize path traversal in filenames', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Create a worker so the message can be delivered
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const formData = new FormData();
      formData.append('toWorkerId', worker!.id);
      formData.append('content', 'test message');

      // Attach a file with a path traversal filename
      const maliciousFile = new File(['malicious content'], '../../etc/passwd', {
        type: 'text/plain',
      });
      formData.append('files', maliciousFile);

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      // The request should succeed (201) because the filename is sanitized
      expect(res.status).toBe(201);

      const body = (await res.json()) as { message: { filePaths?: string[] } };
      expect(body.message).toBeDefined();

      // Verify the saved file path does not contain directory traversal sequences
      if (body.message.filePaths && body.message.filePaths.length > 0) {
        for (const filePath of body.message.filePaths) {
          expect(filePath).not.toContain('..');
          expect(filePath).not.toMatch(/[/\\]\.\.[/\\]/);
        }
      }
    });

    it('should validate session exists before writing files to disk', async () => {
      // Sending to a non-existent session with files should return 404
      // without writing any files to disk (session check happens before file write)
      const formData = new FormData();
      formData.append('toWorkerId', 'some-worker-id');
      formData.append('content', 'hello');

      const file = new File(['test content'], 'test.txt', { type: 'text/plain' });
      formData.append('files', file);

      const res = await app.request('/api/sessions/non-existent-id/messages', {
        method: 'POST',
        body: formData,
      });

      // Session validation happens BEFORE file writing, so we get 404
      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    describe('embedded-agent target (Issue #1260 PR-2)', () => {
      it('should activate a deactivated embedded-agent worker and deliver the message (201)', async () => {
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
          // createdBy is required for embedded-agent activation to mint an
          // MCP caller identity -- see EmbeddedAgentWorkerService's "has no
          // createdBy" guard (runActivation Step 3).
          { createdBy: 'test-user-id' },
        );
        const embeddedWorker = await sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: 'agent-def-1',
        });
        expect(embeddedWorker).toBeDefined();

        expect(fakeEmbeddedSpawn.captured.length).toBe(0);

        const formData = new FormData();
        formData.append('toWorkerId', embeddedWorker!.id);
        formData.append('content', 'hello embedded');

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });

        expect(res.status).toBe(201);
        // Activated as a side effect of delivery (activate-on-delivery, Ruling B).
        expect(fakeEmbeddedSpawn.captured.length).toBe(1);

        const body = (await res.json()) as { message: { content: string } };
        expect(body.message.content).toBe('hello embedded');

        const userMessageWrite = fakeEmbeddedSpawn.stdinWrites
          .map((w) => JSON.parse(w) as { type: string; text?: string })
          .find((c) => c.type === 'user-message');
        expect(userMessageWrite).toBeDefined();
        expect(userMessageWrite!.text).toBe('hello embedded');
      });

      it('should return a classified 400 when embedded-agent activation fails for a non-marker reason', async () => {
        const session = await sessionManager.createSession(
          { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
          // createdBy is required for embedded-agent activation to mint an
          // MCP caller identity -- see EmbeddedAgentWorkerService's "has no
          // createdBy" guard (runActivation Step 3).
          { createdBy: 'test-user-id' },
        );
        const embeddedWorker = await sessionManager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: 'agent-def-1',
        });
        expect(embeddedWorker).toBeDefined();

        fakeEmbeddedSpawn.throwOnNextSpawn = new Error(
          'ENOENT: unstructured internal detail nobody should see client-side',
        );

        const formData = new FormData();
        formData.append('toWorkerId', embeddedWorker!.id);
        formData.append('content', 'hello');

        const res = await app.request(`/api/sessions/${session.id}/messages`, {
          method: 'POST',
          body: formData,
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).not.toContain('ENOENT');
        // Pins the exact literal via the shared constant workers.ts now
        // imports from EmbeddedAgentWorkerService (Issue #1259 consolidation),
        // proving the import is actually wired through end-to-end and not
        // just type-compatible.
        expect(body.error).toBe(GENERIC_EMBEDDED_ACTIVATION_FAILURE_MESSAGE);
      });
    });

    it('should surface an unrelated sessionManager.sendMessage failure as-is instead of a misleading 400 (CodeRabbit PR #1265 finding 1)', async () => {
      // Target a PTY-backed (non-embedded) worker: sendMessage failures for
      // this worker type have nothing to do with embedded-agent activation
      // or delivery, so they must not be classified as such.
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const sendMessageSpy = spyOn(sessionManager, 'sendMessage').mockImplementation(async () => {
        throw new Error('unexpected internal failure');
      });

      const formData = new FormData();
      formData.append('toWorkerId', worker!.id);
      formData.append('content', 'hello');

      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        body: formData,
      });

      sendMessageSpy.mockRestore();

      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('unexpected internal failure');
      expect(body.error).not.toContain('Embedded-agent activation failed');
    });

    it('answers a refusal for a held worker with its text, removes the saved files, and logs no delivery failure', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await sessionManager.createWorker(session.id, { type: 'agent', agentId: 'claude-code' });
      const { vol } = await import('memfs');
      const saved: string[] = [];
      const originalBunWrite = Bun.write;
      Bun.write = (async (dest: unknown) => {
        saved.push(dest as string);
        vol.writeFileSync(dest as string, 'data');
        return 4;
      }) as typeof Bun.write;
      const sendMessageSpy = spyOn(sessionManager, 'sendMessage').mockImplementation(async () => {
        throw new ConversionHoldRefusedError();
      });
      const logError = spyOn(rootLogger, 'error');
      try {
        const formData = new FormData();
        formData.append('toWorkerId', worker!.id);
        formData.append('content', 'hello');
        formData.append('files', new File(['data'], 'test.txt', { type: 'text/plain' }));

        const res = await app.request(`/api/sessions/${session.id}/messages`, { method: 'POST', body: formData });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe(
          'The agent is not ready: answer the prompt in the terminal first. Your message was not sent.',
        );
        expect(saved).toHaveLength(1);
        expect(vol.existsSync(saved[0])).toBe(false);
        expect(logError).not.toHaveBeenCalled();
      } finally {
        Bun.write = originalBunWrite;
        sendMessageSpy.mockRestore();
        logError.mockRestore();
      }
    });
  });

  // ===========================================================================
  // POST /api/sessions/:sessionId/workers — Create worker
  // ===========================================================================

  describe('POST /api/sessions/:sessionId/workers', () => {
    it('should return 404 for non-existent session', async () => {
      const res = await app.request('/api/sessions/non-existent-id/workers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'terminal' }),
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should create a terminal worker successfully', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'terminal' }),
      });

      expect(res.status).toBe(201);

      const body = (await res.json()) as { worker: { id: string; type: string } };
      expect(body.worker).toBeDefined();
      expect(body.worker.id).toBeString();
      expect(body.worker.type).toBe('terminal');
    });

    it('should create a file-viewer worker (no options, no process) and list it', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const ptyCountBefore = ptyFactory.instances.length;

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'file-viewer' }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as { worker: { id: string; type: string; name: string; createdAt: string } };
      expect(body.worker).toEqual({
        id: expect.any(String),
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: expect.any(String),
      });
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);

      const listed = await app.request(`/api/sessions/${session.id}/workers`);
      const listBody = (await listed.json()) as { workers: Array<{ id: string; type: string }> };
      expect(listBody.workers.find((w) => w.id === body.worker.id)?.type).toBe('file-viewer');
    });

    it('should reject a file-viewer worker request that carries an option (strict schema)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'file-viewer', path: 'src' }),
      });

      expect(res.status).toBe(400);
    });

    it('should create an embedded-agent worker (deactivated in Phase 1)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'embedded-agent', embeddedAgentId: 'agent-def-1' }),
      });

      expect(res.status).toBe(201);

      const body = (await res.json()) as {
        worker: { id: string; type: string; embeddedAgentId: string; activated: boolean };
      };
      expect(body.worker).toBeDefined();
      expect(body.worker.id).toBeString();
      expect(body.worker.type).toBe('embedded-agent');
      expect(body.worker.embeddedAgentId).toBe('agent-def-1');
      // Phase 1 never spawns the subprocess, so the worker is deactivated.
      expect(body.worker.activated).toBe(false);
    });

    it('should reject a dangling embeddedAgentId with 400', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'embedded-agent', embeddedAgentId: 'does-not-exist' }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Embedded agent definition not found');
    });

    it('should create an agent worker successfully (Issue #1023: addable mid-session)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'agent', agentId: 'claude-code-builtin' }),
      });

      expect(res.status).toBe(201);

      const body = (await res.json()) as { worker: { id: string; type: string; agentId: string } };
      expect(body.worker).toBeDefined();
      expect(body.worker.id).toBeString();
      expect(body.worker.type).toBe('agent');
      expect(body.worker.agentId).toBe('claude-code-builtin');
    });

    it('should reject an agent worker without agentId with 400', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'agent' }),
      });

      expect(res.status).toBe(400);
    });

    it('should reject an agent worker with an unknown agentId with 400 (Issue #1135)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'agent', agentId: 'does-not-exist' }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Agent not found: does-not-exist');
      // No PTY should be spawned for the rejected worker (only the
      // session's own initial agent PTY from createSession above).
      expect(ptyFactory.instances.length).toBe(1);
    });

    // This worker's VERY FIRST activation is a 'continue'
    // intent (continueConversation: true on creation), so the mint guard
    // (startupIntent !== 'continue') never mints a conversation id for it --
    // it stays on the exact, quoted `claude '-c'` fallback, never --resume.
    it("should forward continueConversation to the agent-type PTY spawn (claude '-c', never minted)", async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'agent',
          agentId: 'claude-code-builtin',
          continueConversation: true,
        }),
      });

      expect(res.status).toBe(201);
      // The agent command is typed into the login shell after the sentinel
      // fires (see worker-manager.ts sentinel-spawn-command.ts), not passed
      // via spawn argv -- so assert against the newest PTY instance's
      // writtenData rather than the spawn call args.
      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty?.writtenData.join('')).toContain("claude '-c'");
      expect(newestPty?.writtenData.join('')).not.toContain('--resume');
    });

    // Issue #1299 PR-1: continueConversation omitted (or false) must still
    // map to the resolver's 'fresh' preference, not silently drift toward
    // 'continue' -- this is the create-worker mirror of the restart-all
    // fresh-preservation test.
    it("should NOT forward the continue template when continueConversation is omitted [POLARITY]", async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'agent',
          agentId: 'claude-code-builtin',
        }),
      });

      expect(res.status).toBe(201);
      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty?.writtenData.join('')).not.toContain('claude -c');
    });

    it('should reject continueConversation on the embedded-agent variant (strict union, 400)', async () => {
      // continueConversation is only a field of the terminal variant. The
      // request union is composed of strictObjects, so an embedded-agent body
      // carrying continueConversation matches neither branch and is rejected.
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'embedded-agent',
          embeddedAgentId: 'agent-def-1',
          continueConversation: true,
        }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // DELETE /api/sessions/:sessionId/workers/:workerId
  // ===========================================================================

  describe('DELETE /api/sessions/:sessionId/workers/:workerId', () => {
    it('should return 404 for non-existent session', async () => {
      const res = await app.request('/api/sessions/non-existent-id/workers/some-worker-id', {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('should return 404 for non-existent worker in existing session', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(`/api/sessions/${session.id}/workers/non-existent-worker`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Worker');
    });
  });

  describe('PATCH /api/sessions/:sessionId/workers/:workerId/name', () => {
    function rename(sessionId: string, workerId: string, body: unknown) {
      return app.request(`/api/sessions/${sessionId}/workers/${workerId}/name`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    async function createTerminal() {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const terminal = await sessionManager.createWorker(session.id, { type: 'terminal' });
      return { session, terminal: terminal! };
    }

    it('renames the worker and returns { worker } with the new name', async () => {
      const { session, terminal } = await createTerminal();

      const res = await rename(session.id, terminal.id, { name: 'build watch' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { worker: SharedWorker };
      expect(body.worker.id).toBe(terminal.id);
      expect(body.worker.name).toBe('build watch');
    });

    it('stores the trimmed name', async () => {
      const { session, terminal } = await createTerminal();

      const res = await rename(session.id, terminal.id, { name: '  build watch  ' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { worker: SharedWorker };
      expect(body.worker.name).toBe('build watch');
      const stored = sessionManager.getSession(session.id)!.workers.find((w) => w.id === terminal.id);
      expect(stored!.name).toBe('build watch');
    });

    it('returns 404 for an unknown session', async () => {
      const res = await rename('non-existent-id', 'some-worker-id', { name: 'x' });

      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('returns 404 for an unknown worker in an existing session', async () => {
      const { session } = await createTerminal();

      const res = await rename(session.id, 'non-existent-worker', { name: 'x' });

      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Worker');
    });

    it.each([
      ['an empty name', ''],
      ['a whitespace-only name', '   '],
      ['a name over 64 characters', 'a'.repeat(65)],
    ])('returns 400 for %s', async (_label, name) => {
      const { session, terminal } = await createTerminal();

      const res = await rename(session.id, terminal.id, { name });

      expect(res.status).toBe(400);
    });

    it('accepts a name of exactly 64 characters', async () => {
      const { session, terminal } = await createTerminal();

      const res = await rename(session.id, terminal.id, { name: 'a'.repeat(64) });

      expect(res.status).toBe(200);
    });

    it('returns 400 for an unknown key', async () => {
      const { session, terminal } = await createTerminal();

      const res = await rename(session.id, terminal.id, { name: 'x', leaked: 1 });

      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // PATCH /api/sessions/:sessionId/workers/:workerId  (Compaction toggle)
  // ===========================================================================

  describe('PATCH /api/sessions/:sessionId/workers/:workerId', () => {
    async function createEmbeddedWorker() {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'agent-def-1',
      });
      return { session, worker: worker! };
    }

    function patch(sessionId: string, workerId: string, body: unknown) {
      return app.request(`/api/sessions/${sessionId}/workers/${workerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('defaults a newly-created embedded-agent worker to autoCompaction ON', async () => {
      // Not incidental: ON-by-default is the owner decision the whole
      // compaction swap rests on, and it has to hold at worker creation as
      // well as at migration.
      const { worker } = await createEmbeddedWorker();
      expect(worker.type).toBe('embedded-agent');
      if (worker.type === 'embedded-agent') {
        expect(worker.autoCompaction).toBe(true);
      }
    });

    it('turns autoCompaction OFF and returns the updated worker', async () => {
      const { session, worker } = await createEmbeddedWorker();

      const res = await patch(session.id, worker.id, { autoCompaction: false });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { worker: { type: string; autoCompaction: boolean } };
      expect(body.worker.type).toBe('embedded-agent');
      expect(body.worker.autoCompaction).toBe(false);
    });

    it('persists the change so a subsequent read sees it (the server is the source of truth)', async () => {
      const { session, worker } = await createEmbeddedWorker();

      await patch(session.id, worker.id, { autoCompaction: false });

      const readBack = sessionManager
        .getSession(session.id)!
        .workers.find((w) => w.id === worker.id)!;
      expect(readBack.type).toBe('embedded-agent');
      if (readBack.type === 'embedded-agent') {
        expect(readBack.autoCompaction).toBe(false);
      }
    });

    it('turns it back ON (the toggle is not one-way)', async () => {
      const { session, worker } = await createEmbeddedWorker();

      await patch(session.id, worker.id, { autoCompaction: false });
      const res = await patch(session.id, worker.id, { autoCompaction: true });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { worker: { autoCompaction: boolean } };
      expect(body.worker.autoCompaction).toBe(true);
    });

    it('succeeds on a worker whose subprocess is not running', async () => {
      // The ordinary case, not an edge case: a worker is deactivated before
      // its first activation and after every server restart, and the toggle
      // must be settable in exactly that state -- which is why this is REST
      // and not a worker-socket command.
      const { session, worker } = await createEmbeddedWorker();
      expect(fakeEmbeddedSpawn.captured.length).toBe(0);

      const res = await patch(session.id, worker.id, { autoCompaction: false });

      expect(res.status).toBe(200);
      expect(fakeEmbeddedSpawn.captured.length).toBe(0);
    });

    it('returns 404 for a non-existent session', async () => {
      const res = await patch('non-existent-id', 'some-worker-id', { autoCompaction: false });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Session');
    });

    it('returns 404 for a non-existent worker in an existing session', async () => {
      const { session } = await createEmbeddedWorker();

      const res = await patch(session.id, 'non-existent-worker', { autoCompaction: false });

      expect(res.status).toBe(404);
    });

    it('returns 404 for a worker of the wrong type', async () => {
      // A terminal worker has no compaction to toggle. 404 rather than 400:
      // from the caller's side there is nothing at this address to patch.
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const terminal = await sessionManager.createWorker(session.id, { type: 'terminal' });

      const res = await patch(session.id, terminal!.id, { autoCompaction: false });

      expect(res.status).toBe(404);
    });

    it('rejects a body without autoCompaction', async () => {
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, {});
      expect(res.status).toBe(400);
    });

    it('rejects a non-boolean autoCompaction', async () => {
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, { autoCompaction: 'yes' });
      expect(res.status).toBe(400);
    });

    it('rejects an unknown field (strictObject)', async () => {
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, { autoCompaction: true, leaked: 'x' });
      expect(res.status).toBe(400);
    });

    // ---- The mid-run parameter branch (agent-surface.md Phase 3) ----

    it('applies a body that carries only the mid-run parameter fields, and returns the updated worker', async () => {
      const { session, worker } = await createEmbeddedWorker();

      const res = await patch(session.id, worker.id, { model: 'gpt-5', contextWindowTokens: null });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        worker: { model?: string; contextWindowTokens?: number; hasParameterOverride: boolean };
      };
      expect(body.worker.model).toBe('gpt-5');
      expect(body.worker.hasParameterOverride).toBe(true);
      // Ruling 4: a model override with no declared window is indeterminate,
      // NOT the definition's own window.
      expect(body.worker.contextWindowTokens).toBeUndefined();
    });

    it('persists the parameter override so a subsequent read sees it', async () => {
      const { session, worker } = await createEmbeddedWorker();

      await patch(session.id, worker.id, { reasoningEffort: 'high' });

      const readBack = sessionManager
        .getSession(session.id)!
        .workers.find((w) => w.id === worker.id)!;
      expect(readBack.type).toBe('embedded-agent');
      if (readBack.type === 'embedded-agent') {
        expect(readBack.reasoningEffort).toBe('high');
      }
    });

    it('clears an override when the field is null (absent and null are different instructions)', async () => {
      const { session, worker } = await createEmbeddedWorker();
      await patch(session.id, worker.id, { reasoningEffort: 'high' });

      const res = await patch(session.id, worker.id, { reasoningEffort: null });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        worker: { reasoningEffort: string | null; hasParameterOverride: boolean };
      };
      expect(body.worker.reasoningEffort).toBeNull();
      expect(body.worker.hasParameterOverride).toBe(false);
    });

    it('applies BOTH writes when the body carries autoCompaction AND parameter fields', async () => {
      // Guards the shape of the two guards themselves: each must gate on its
      // own keys, not on "the body has other keys".
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, {
        autoCompaction: false,
        reasoningEffort: 'high',
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        worker: { autoCompaction: boolean; reasoningEffort: string | null };
      };
      expect(body.worker.autoCompaction).toBe(false);
      // The response is the worker AFTER both writes -- the parameter write
      // runs second and its return value is what the route reports.
      expect(body.worker.reasoningEffort).toBe('high');
    });

    it('returns 400 when the shared validator rejects the values (a ValidationError, not a 500)', async () => {
      const { session, worker } = await createEmbeddedWorker();

      const res = await patch(session.id, worker.id, { reasoningEffort: '   ' });

      expect(res.status).toBe(400);
    });

    it('returns 404 for a worker of the wrong type on the parameter branch too', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const terminal = await sessionManager.createWorker(session.id, { type: 'terminal' });

      const res = await patch(session.id, terminal!.id, { reasoningEffort: 'high' });

      expect(res.status).toBe(404);
    });

    it('rejects contextWindowTokens without a model at the wire (Ruling 4, schema-level)', async () => {
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, { contextWindowTokens: 32000 });
      expect(res.status).toBe(400);
    });

    it('rejects a non-null model with no contextWindowTokens at the wire (Ruling 4, schema-level)', async () => {
      const { session, worker } = await createEmbeddedWorker();
      const res = await patch(session.id, worker.id, { model: 'gpt-5' });
      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  describe('PATCH /api/sessions/:sessionId/workers/:workerId on a terminal agent worker (Issue #2410)', () => {
    async function createAgentWorker() {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      return { sessionId: session.id, workerId: session.workers.find((w) => w.type === 'agent')!.id };
    }

    function patch(sessionId: string, workerId: string, body: unknown) {
      return app.request(`/api/sessions/${sessionId}/workers/${workerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('sets and clears the model and returns the worker', async () => {
      const { sessionId, workerId } = await createAgentWorker();

      const set = await patch(sessionId, workerId, { model: 'opus-x' });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({ worker: { id: workerId, type: 'agent', model: 'opus-x' } });

      const cleared = await patch(sessionId, workerId, { model: null });
      expect(cleared.status).toBe(200);
      expect(((await cleared.json()) as { worker: object }).worker).not.toHaveProperty('model');
    });

    it('answers 400 for a value the agent cannot take', async () => {
      const { sessionId, workerId } = await createAgentWorker();

      const res = await patch(sessionId, workerId, { reasoningEffort: 'high' });

      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('"reasoningEffort"');
    });

    it.each([
      [{}],
      [{ autoCompaction: true }],
      [{ model: 'opus-x', contextWindowTokens: 1000 }],
      [{ model: 7 }],
    ])('answers 400 for the body %j (strict schema)', async (body) => {
      const { sessionId, workerId } = await createAgentWorker();

      expect((await patch(sessionId, workerId, body)).status).toBe(400);
    });

    it('answers 404 for a plain terminal worker', async () => {
      const { sessionId } = await createAgentWorker();
      const terminal = await sessionManager.createWorker(sessionId, { type: 'terminal' });

      expect((await patch(sessionId, terminal!.id, { reasoningEffort: 'high' })).status).toBe(404);
    });

    it('answers 404 for a session that is not in memory and for an unknown worker', async () => {
      const { sessionId } = await createAgentWorker();

      expect((await patch('not-in-memory', 'w', { model: 'opus-x' })).status).toBe(404);
      expect((await patch(sessionId, 'unknown', { model: 'opus-x' })).status).toBe(404);
    });

    it('answers 409 session_pausing while the session is pausing', async () => {
      const { sessionId, workerId } = await createAgentWorker();
      sessionManager.isPausing = () => true;

      const res = await patch(sessionId, workerId, { model: 'opus-x' });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'session_pausing' });
    });

    it('answers 409 session_conversion_conflict while the lifecycle lock is held, then 200', async () => {
      const { sessionId, workerId } = await createAgentWorker();
      expect(sessionManager.acquireSessionLifecycleLock(sessionId)).toBe(true);

      const res = await patch(sessionId, workerId, { model: 'opus-x' });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'session_conversion_conflict',
        error: expect.stringContaining('a resume, conversion or deletion is in progress'),
      });

      sessionManager.releaseSessionLifecycleLock(sessionId);
      expect((await patch(sessionId, workerId, { model: 'opus-x' })).status).toBe(200);
    });
  });

  // ===========================================================================
  // POST /api/sessions/:sessionId/workers/:workerId/restart
  // ===========================================================================

  describe('POST /api/sessions/:sessionId/workers/:workerId/restart', () => {
    it('should return 404 for non-existent worker', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const res = await app.request(
        `/api/sessions/${session.id}/workers/non-existent-worker/restart`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );

      expect(res.status).toBe(404);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Worker');
    });

    // Failed with the production files as they were before the gate (both requests were accepted).
    it('answers 409 with its code and message while a restart of that worker is in progress', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, { type: 'agent', agentId: 'claude-code' });
      const { workerManager } = sessionManager as unknown as { workerManager: WorkerManager };
      const activate = workerManager.activateAgentWorkerPty.bind(workerManager);
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const spy = spyOn(workerManager, 'activateAgentWorkerPty').mockImplementationOnce(async (target, params) => {
        reached.resolve();
        await gate.promise;
        await activate(target, params);
      });
      const restart = async (body: object) =>
        app.request(`/api/sessions/${session.id}/workers/${worker!.id}/restart`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const first = restart({});
      try {
        await reached.promise;

        for (const body of [{}, { embeddedAgentId: 'agent-def-1' }]) {
          const res = await restart(body);

          expect(res.status).toBe(409);
          expect(await res.json()).toEqual({
            error: 'This agent is already restarting. Try again in a moment.',
            code: 'worker_restart_in_progress',
          });
        }
      } finally {
        gate.resolve();
        await first;
        spy.mockRestore();
      }
      expect((await first).status).toBe(200);
    });

    it('routes a request body carrying embeddedAgentId to the cross-type conversion path', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const restartSpy = spyOn(sessionManager, 'restartAgentWorkerAsEmbedded');
      const terminalRestartSpy = spyOn(sessionManager, 'restartAgentWorker');
      try {
        const res = await app.request(
          `/api/sessions/${session.id}/workers/${worker!.id}/restart`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embeddedAgentId: 'agent-def-1' }),
          }
        );

        expect(res.status).toBe(200);
        const body = (await res.json()) as { worker: { type: string } };
        expect(body.worker.type).toBe('embedded-agent');

        expect(restartSpy).toHaveBeenCalledWith(session.id, worker!.id, 'agent-def-1', undefined);
        expect(terminalRestartSpy).not.toHaveBeenCalled();
      } finally {
        restartSpy.mockRestore();
        terminalRestartSpy.mockRestore();
      }
    });

    it('rejects a body carrying both embeddedAgentId and continueConversation with 400 at the schema layer', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/restart`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeddedAgentId: 'agent-def-1', continueConversation: true }),
        }
      );

      expect(res.status).toBe(400);
    });

    it('rejects a body carrying both embeddedAgentId and agentId with 400 at the schema layer', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'agent',
        agentId: 'claude-code',
      });
      expect(worker).not.toBeNull();

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/restart`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeddedAgentId: 'agent-def-1', agentId: 'claude-code' }),
        }
      );

      expect(res.status).toBe(400);
    });

    it('rejects a terminal-member restart (no agentId) against an embedded-agent existing worker with 400 (R2 runtime check, Issue #1592)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'agent-def-1',
      });
      expect(worker).not.toBeNull();

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/restart`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );

      expect(res.status).toBe(400);
    });

    it("rejects a terminal-member restart with continueConversation: true against an embedded-agent existing worker with 400 (R2 runtime check, Issue #1592)", async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'agent-def-1',
      });
      expect(worker).not.toBeNull();

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/restart`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ continueConversation: true, agentId: 'claude-code' }),
        }
      );

      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // GET /api/sessions/:sessionId/workers/:workerId/diff
  // Re-resolves the persisted base *spec* to a concrete hash at diff time (#800)
  // ===========================================================================

  describe('GET /api/sessions/:sessionId/workers/:workerId/diff', () => {
    it('resolves the base spec to a hash and diffs against the resolved hash', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Create a git-diff worker whose persisted baseCommit is a SPEC (not a hash).
      const worker = await sessionManager.createWorker(session.id, {
        type: 'git-diff',
        baseCommit: 'merge-base:origin/main',
      });
      expect(worker).not.toBeNull();
      expect(worker!.type).toBe('git-diff');

      // resolveBaseSpec for a `merge-base:` spec calls getMergeBaseSafe(ref, HEAD).
      mockGit.getMergeBaseSafe.mockImplementation((ref1: string) =>
        Promise.resolve(ref1 === 'origin/main' ? 'resolvedbase999' : null),
      );
      // getDiffData reads these; defaults are empty, set a numstat so a file appears.
      mockGit.getDiff.mockImplementation(() => Promise.resolve('diff --git a/foo b/foo\n'));
      mockGit.getDiffNumstat.mockImplementation(() => Promise.resolve('1\t0\tfoo\n'));

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/diff`,
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        summary: { baseCommit: string; files: { path: string }[] };
        rawDiff: string;
      };

      // The diff must have been computed against the RESOLVED hash, not the raw spec.
      expect(body.summary.baseCommit).toBe('resolvedbase999');
      expect(body.summary.baseCommit).not.toBe('merge-base:origin/main');
      expect(body.summary.files.map((f) => f.path)).toContain('foo');
      // getDiff was invoked with the resolved hash as its base ref.
      const getDiffCalls = mockGit.getDiff.mock.calls;
      expect(getDiffCalls.length).toBeGreaterThan(0);
      expect(getDiffCalls[0][0]).toBe('resolvedbase999');
    });

    it('surfaces a 4xx error when the base spec cannot be resolved (no silent empty diff)', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const worker = await sessionManager.createWorker(session.id, {
        type: 'git-diff',
        baseCommit: 'merge-base:origin/main',
      });
      expect(worker).not.toBeNull();

      // Resolution genuinely fails (unrelated histories / deleted ref).
      mockGit.getMergeBaseSafe.mockImplementation(() => Promise.resolve(null));

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/diff`,
      );

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Could not resolve diff base');
      expect(body.error).toContain('merge-base:origin/main');
    });

    it('threads the session spawn username into the git-diff service (Issue #869 + CodeRabbit lesson)', async () => {
      // The route must forward the SESSION'S spawn user (resolved via
      // resolveSpawnUsername(session.createdBy, userRepository)), NOT the
      // authenticated viewer. For shared sessions the spawn user is the
      // shared account, so using the viewer's identity would reintroduce
      // dubious-ownership / missing-credential errors on user-owned worktrees.
      //
      // Override the route's appContext with a userRepository stub that
      // resolves a known createdBy to a specific OS username. The mockGit.*
      // calls then receive that username as their trailing argument.
      const mockUserRepository: any = {
        findById: (id: string) =>
          id === 'shared-account-id'
            ? Promise.resolve({ id, username: 'sharedacct', homeDir: '/home/sharedacct' })
            : Promise.resolve(null),
      };
      const elevatedApp = new Hono<AppBindings>();
      elevatedApp.use('*', async (c, next) => {
        c.set('appContext', asAppContext({ sessionManager, userRepository: mockUserRepository }));
        await next();
      });
      elevatedApp.onError(onApiError);
      elevatedApp.route('/api', api);

      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      // Patch the internal session's createdBy directly to simulate a shared
      // session. The public Session returned by getSession is a fresh object
      // each call, so we must mutate the internal map entry.
      const internalSessions = getSessionsForTest(sessionManager);
      const internalSession = internalSessions.get(session.id)!;
      internalSession.createdBy = 'shared-account-id';

      const worker = await sessionManager.createWorker(session.id, {
        type: 'git-diff',
        baseCommit: 'merge-base:origin/main',
      });
      expect(worker).not.toBeNull();

      mockGit.getMergeBaseSafe.mockImplementation(() => Promise.resolve('resolvedbase999'));
      mockGit.getDiff.mockImplementation(() => Promise.resolve(''));
      mockGit.getDiffNumstat.mockImplementation(() => Promise.resolve(''));
      mockGit.getMergeBaseSafe.mockClear();

      const res = await elevatedApp.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/diff`,
      );

      expect(res.status).toBe(200);
      // mockGit.getMergeBaseSafe is called as
      // (ref1, ref2, cwd, requestUser). Assert the SHARED-account username
      // landed there, NOT the authenticated viewer.
      const calls = mockGit.getMergeBaseSafe.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const lastCall = calls[calls.length - 1];
      expect(lastCall[3]).toBe('sharedacct');
    });
  });

  // ===========================================================================
  // GET /api/sessions/:sessionId/workers/:workerId/diff/file
  // ===========================================================================

  describe('GET /api/sessions/:sessionId/workers/:workerId/diff/file', () => {
    it('resolves the base spec then returns the per-file diff', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const worker = await sessionManager.createWorker(session.id, {
        type: 'git-diff',
        baseCommit: 'merge-base:origin/main',
      });
      expect(worker).not.toBeNull();

      mockGit.getMergeBaseSafe.mockImplementation(() => Promise.resolve('resolvedbase999'));
      // getFileDiff uses gitRaw(['diff', baseCommit, '--', filePath]).
      mockGit.gitRaw.mockImplementation(() =>
        Promise.resolve('diff --git a/foo b/foo\n+added\n'),
      );

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/diff/file?path=foo`,
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as { rawDiff: string };
      expect(body.rawDiff).toContain('diff --git a/foo b/foo');
      // The per-file diff resolved the spec to a hash before calling git diff.
      const gitRawCalls = mockGit.gitRaw.mock.calls;
      const fileDiffCall = gitRawCalls.find((args) => args[0]?.[0] === 'diff');
      expect(fileDiffCall).toBeDefined();
      // args[0] is the git arg array: ['diff', <resolvedBase>, '--', 'foo'].
      expect(fileDiffCall![0][1]).toBe('resolvedbase999');
    });

    it('surfaces a 4xx error when the base spec cannot be resolved', async () => {
      const session = await sessionManager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const worker = await sessionManager.createWorker(session.id, {
        type: 'git-diff',
        baseCommit: 'merge-base:origin/main',
      });
      expect(worker).not.toBeNull();

      mockGit.getMergeBaseSafe.mockImplementation(() => Promise.resolve(null));

      const res = await app.request(
        `/api/sessions/${session.id}/workers/${worker!.id}/diff/file?path=foo`,
      );

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Could not resolve diff base');
    });
  });

  // ===========================================================================
  // GET /api/sessions/:sessionId/workers/:workerId/files/tree and /files/content
  // Wiring only (memfs): session / worker / access checks and the happy path.
  // The boundary table against real files lives in workers-files-real-fs.test.ts.
  // ===========================================================================

  describe('GET /api/sessions/:sessionId/workers/:workerId/files/(tree|content)', () => {
    async function sessionWithViewer(createdBy?: string) {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        createdBy ? { createdBy } : undefined,
      );
      const viewer = await sessionManager.createWorker(session.id, { type: 'file-viewer' });
      expect(viewer).not.toBeNull();
      return { session, viewer: viewer! };
    }

    const urls = (sessionId: string, workerId: string) => [
      `/api/sessions/${sessionId}/workers/${workerId}/files/tree`,
      `/api/sessions/${sessionId}/workers/${workerId}/files/content?path=hello.txt`,
    ];

    it('lists the session directory and reads a file for a file-viewer worker', async () => {
      const { session, viewer } = await sessionWithViewer();
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        '/test/path/hello.txt': 'hi there\n',
        '/test/path/sub/inner.ts': 'export {};\n',
      });

      const [treeUrl, contentUrl] = urls(session.id, viewer.id);
      const tree = await app.request(treeUrl);
      expect(tree.status).toBe(200);
      expect(await tree.json()).toEqual({
        path: '',
        entries: [
          { name: 'sub', kind: 'dir' },
          { name: 'hello.txt', kind: 'file' },
        ],
      });

      const content = await app.request(contentUrl);
      expect(content.status).toBe(200);
      expect(await content.json()).toEqual({
        path: 'hello.txt',
        kind: 'text',
        content: 'hi there\n',
        size: 9,
        truncated: false,
        language: 'text',
      });
    });

    it('404 for an unknown session and for an unknown worker', async () => {
      const { session } = await sessionWithViewer();
      for (const url of urls('nope', 'x')) expect((await app.request(url)).status).toBe(404);
      for (const url of urls(session.id, 'nope')) expect((await app.request(url)).status).toBe(404);
    });

    it('400 for a worker that is not a file-viewer worker (terminal and git-diff)', async () => {
      const { session } = await sessionWithViewer();
      const terminal = await sessionManager.createWorker(session.id, { type: 'terminal' });
      const gitDiff = session.workers.find((w) => w.type === 'git-diff')!;
      for (const worker of [terminal!, gitDiff]) {
        for (const url of urls(session.id, worker.id)) {
          const res = await app.request(url);
          expect(res.status).toBe(400);
          expect(((await res.json()) as { error: string }).error).toContain('not a file-viewer worker');
        }
      }
    });

    it('the content route needs a path', async () => {
      const { session, viewer } = await sessionWithViewer();
      const res = await app.request(`/api/sessions/${session.id}/workers/${viewer.id}/files/content`);
      expect(res.status).toBe(400);
    });

    it('403 for a multi-user non-owner on both routes; the owner and a single-user caller pass the access check', async () => {
      const { session, viewer } = await sessionWithViewer('someone-else-id');
      const originalAuthMode = serverConfig.AUTH_MODE;
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
      try {
        for (const url of urls(session.id, viewer.id)) expect((await app.request(url)).status).toBe(403);
      } finally {
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
      }
      // Single-user mode never checks ownership (createdBy is someone else here).
      expect((await app.request(urls(session.id, viewer.id)[0])).status).toBe(200);
    });
  });

  // ===========================================================================
  // POST /api/sessions/:sessionId/workers/:workerId/mcp-permissions
  // (epic #1636 Phase 5 PR-2)
  // ===========================================================================

  describe('POST /api/sessions/:sessionId/workers/:workerId/mcp-permissions', () => {
    async function createWorktreeSdkWorker(createdBy = 'test-user-id') {
      const session = await sessionManager.createSession(
        { type: 'worktree', locationPath: '/test/path', repositoryId: 'repo-1', worktreeId: 'feature-branch', agentId: 'claude-code' },
        { createdBy },
      );
      const worker = await sessionManager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'sdk-def-1',
      });
      return { sessionId: session.id, workerId: worker!.id };
    }

    async function seedDiscovered(sessionId: string, workerId: string) {
      await sessionManager.activateEmbeddedAgentWorker(sessionId, workerId);
      fakeEmbeddedSpawn.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [
            { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' },
            { name: 'reserved-only', scope: 'reserved' },
            { name: 'bad-server', scope: 'project', hash: 'hash-bad', decision: 'invalid' },
          ],
        })}\n`,
      );
      const start = Date.now();
      while (true) {
        const w = sessionManager.getSession(sessionId)!.workers.find((x) => x.id === workerId);
        if (w && w.type === 'embedded-agent' && w.mcpServers !== undefined) return;
        if (Date.now() - start > 1000) throw new Error('timed out waiting for discovery');
        await new Promise((r) => setTimeout(r, 2));
      }
    }

    it('returns 404 for a nonexistent session', async () => {
      const res = await app.request('/api/sessions/no-such-session/workers/w/mcp-permissions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x', hash: 'y', decision: 'allow' }),
      });
      expect(res.status).toBe(404);
    });

    it('records the decision for a quick session under the path key (Issue #1786)', async () => {
      const session = await sessionManager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await sessionManager.createWorker(session.id, { type: 'embedded-agent', embeddedAgentId: 'sdk-def-1' });
      await seedDiscovered(session.id, worker!.id);

      const res = await app.request(`/api/sessions/${session.id}/workers/${worker!.id}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { worker: { mcpServers?: Array<{ name: string; decision?: string }> } };
      expect(body.worker.mcpServers?.find((s) => s.name === 'chrome-devtools')?.decision).toBe('allowed');

      expect(mcpUpsert).toHaveBeenCalledTimes(1);
      const call = mcpUpsert.mock.calls[0]![0];
      expect(call.scope).toEqual({ kind: 'path', locationPath: '/test/path' });
    });

    it('returns 404 for a (name, hash) pair that was never discovered', async () => {
      const { sessionId, workerId } = await createWorktreeSdkWorker();
      await seedDiscovered(sessionId, workerId);

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'never-discovered', hash: 'hash-x', decision: 'allow' }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 404 when the name matches a discovered pair but the hash differs (hoisted resolvePermissionDecisions is keyed on the hash)', async () => {
      // Pins that the route's adoption of the hoisted
      // `resolvePermissionDecisions` helper (lib/mcp-server-permissions.ts)
      // preserves the pre-existing classification for THIS specific
      // boundary -- same server name, different discovered hash -- not
      // just the "name never seen at all" shape the sibling test above
      // covers.
      const { sessionId, workerId } = await createWorktreeSdkWorker();
      await seedDiscovered(sessionId, workerId);

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'chrome-devtools', hash: 'a-different-hash', decision: 'allow' }),
      });

      expect(res.status).toBe(404);
    });

    it('returns 409 for a pair discovered as invalid', async () => {
      const { sessionId, workerId } = await createWorktreeSdkWorker();
      await seedDiscovered(sessionId, workerId);

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'bad-server', hash: 'hash-bad', decision: 'allow' }),
      });

      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('invalid');
    });

    it('deny then allow on the same pair is last-write-wins (one durable row, response reflects allow)', async () => {
      const { sessionId, workerId } = await createWorktreeSdkWorker();
      await seedDiscovered(sessionId, workerId);

      const denyRes = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'chrome-devtools', hash: 'hash-1', decision: 'deny' }),
      });
      expect(denyRes.status).toBe(200);

      const allowRes = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }),
      });
      expect(allowRes.status).toBe(200);
      const body = (await allowRes.json()) as { worker: { mcpServers?: Array<{ name: string; decision?: string }> } };
      expect(body.worker.mcpServers?.find((s) => s.name === 'chrome-devtools')?.decision).toBe('allowed');

      expect(mcpUpsert).toHaveBeenCalledTimes(2);
    });

    it('{ all: true } on a DORMANT worker (never activated) is a 200 no-op: no row written, nothing discovered yet', async () => {
      // A worktree session's embedded-agent worker created but never
      // activated has no `mcpServers` reading at all -- but the route's
      // pair-validation runs against `worker.mcpServers ?? []`, so an
      // undiscovered pair on a dormant worker is 404, matching the "never
      // discovered" case above. This test instead exercises `{ all: true }`
      // against an empty discovered set, which is a legitimate no-op.
      const { sessionId, workerId } = await createWorktreeSdkWorker();

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });

      expect(res.status).toBe(200);
      expect(mcpUpsert).not.toHaveBeenCalled();
    });

    it('{ all: true } allows every currently-pending pair and no others', async () => {
      const { sessionId, workerId } = await createWorktreeSdkWorker();
      await sessionManager.activateEmbeddedAgentWorker(sessionId, workerId);
      fakeEmbeddedSpawn.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [
            { name: 'pending-1', scope: 'project', hash: 'hash-1', decision: 'pending' },
            { name: 'pending-2', scope: 'project', hash: 'hash-2', decision: 'pending' },
            { name: 'already-allowed', scope: 'project', hash: 'hash-3', decision: 'allowed' },
          ],
        })}\n`,
      );
      const start = Date.now();
      while (true) {
        const w = sessionManager.getSession(sessionId)!.workers.find((x) => x.id === workerId);
        if (w && w.type === 'embedded-agent' && w.mcpServers !== undefined) break;
        if (Date.now() - start > 1000) throw new Error('timed out waiting for discovery');
        await new Promise((r) => setTimeout(r, 2));
      }

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });

      expect(res.status).toBe(200);
      expect(mcpUpsert).toHaveBeenCalledTimes(2);
      const body = (await res.json()) as { worker: { mcpServers?: Array<{ name: string; decision?: string }> } };
      expect(body.worker.mcpServers?.find((s) => s.name === 'pending-1')?.decision).toBe('allowed');
      expect(body.worker.mcpServers?.find((s) => s.name === 'pending-2')?.decision).toBe('allowed');
      expect(body.worker.mcpServers?.find((s) => s.name === 'already-allowed')?.decision).toBe('allowed');
    });

    it('403 for a multi-user non-owner on a personal session', async () => {
      const { sessionId, workerId } = await createWorktreeSdkWorker('someone-else-id');
      const originalAuthMode = serverConfig.AUTH_MODE;
      (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
      try {
        const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ all: true }),
        });
        expect(res.status).toBe(403);
      } finally {
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
      }
    });

    it('200 in single-user mode regardless of createdBy', async () => {
      expect(isMultiUserAuthMode()).toBe(false);
      const { sessionId, workerId } = await createWorktreeSdkWorker('someone-else-id');

      const res = await app.request(`/api/sessions/${sessionId}/workers/${workerId}/mcp-permissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });

      expect(res.status).toBe(200);
    });
  });
});
