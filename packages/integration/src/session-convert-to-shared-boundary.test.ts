/**
 * Client-Server Boundary Test: POST /api/sessions/:id/convert-to-shared
 *
 * Spec: docs/design/shared-orchestrator-session.md, "Converting a Personal
 * Session to a Shared Session".
 *
 * Exercises the real chain:
 *   real HTTP POST /api/sessions/:id/convert-to-shared (real Hono router, real
 *   auth middleware)
 *     -> real route handler (packages/server/src/routes/sessions.ts)
 *     -> real SessionOwnershipConversionService (real SQLite, real
 *        SessionManager pause / resume, real SharedAccountRegistry)
 *     -> real c.json() serialization -> res.json()
 * and then reads the persisted `sessions` row back to pin the stored ownership.
 *
 * Recorded proxies (pre-pr-completeness.md Q13):
 *   - AUTH_MODE is flipped to 'multi-user' on `serverConfig` (the service reads
 *     it per call), while the caller is authenticated by SingleUserMode with
 *     TEST_AUTH_USER. The five authorization checks and the ownership rewrite
 *     are production-real; the OS-level user switch is not exercised.
 *   - The PTY provider is the mock one, so no agent process is spawned.
 *   - The `bootstrapSafeDirectory` dependency is a no-op: its real
 *     implementation runs a git command as the shared OS account through the
 *     privilege-elevation helper, which does not exist on a test host. Every
 *     other dependency is wired exactly as `createTestContext` wires it.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
  createTestApp,
  ensureTestAuthUser,
  TEST_AUTH_USER,
} from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { SessionOwnershipConversionService } from '@agent-console/server/src/services/session-ownership-conversion-service';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { SharedAccountRegistry } from '@agent-console/server/src/services/shared-account-registry';
import { serverConfig } from '@agent-console/server/src/lib/server-config';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';

const REPO_PATH = '/test/repo-convert';
const WORKTREE_PATH = '/test/repo-convert-wt';
const SHARED = { id: 'shared-account', username: 'shared-account', homeDir: '/home/shared-account' };
const OTHER = { id: 'other-user', username: 'other-user', homeDir: '/home/other-user' };

interface ConvertBody {
  outcome: string;
  session: { id: string; createdBy?: string; isShared: boolean };
  message?: string;
  code?: string;
}

describe('Client-Server Boundary: POST /api/sessions/:id/convert-to-shared', () => {
  const originalAuthMode = serverConfig.AUTH_MODE;
  const originalHome = process.env.AGENT_CONSOLE_HOME;
  let ctx: AppContext;
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let repositoryId: string;
  let testHome: string;
  let registry: SharedAccountRegistry;

  async function createWorktreeSession(createdBy: string): Promise<string> {
    const session = await ctx.sessionManager.createSession(
      {
        type: 'worktree',
        locationPath: WORKTREE_PATH,
        repositoryId,
        worktreeId: `wt-${randomUUID()}`,
        agentId: CLAUDE_CODE_AGENT_ID,
      },
      { createdBy },
    );
    return session.id;
  }

  async function readRow(sessionId: string) {
    return ctx.db
      .selectFrom('sessions')
      .select(['created_by', 'initiated_by'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
  }

  async function convert(sessionId: string): Promise<Response> {
    return app.request(`/api/sessions/${sessionId}/convert-to-shared`, { method: 'POST' });
  }

  beforeEach(async () => {
    await setupTestEnvironment();
    // Artifact files are written with Bun-native IO, which bypasses memfs.
    testHome = path.join(os.tmpdir(), `agent-console-convert-boundary-${randomUUID()}`);
    process.env.AGENT_CONSOLE_HOME = testHome;
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';

    setupMemfs({
      [`${REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      [`${WORKTREE_PATH}/.keep`]: '',
    });

    registry = SharedAccountRegistry.createDisabled();
    ctx = await createTestContext({
      ptyProvider: createMockPtyProvider(),
      sharedAccountRegistry: registry,
      assertSpawnCwdFn: async () => {},
    });

    await ensureTestAuthUser(ctx.db);
    const now = new Date().toISOString();
    for (const u of [SHARED, OTHER]) {
      await ctx.db
        .insertInto('users')
        .values({ id: u.id, os_uid: null, username: u.username, home_dir: u.homeDir, created_at: now, updated_at: now })
        .execute();
    }
    await ctx.db.insertInto('shared_accounts').values({ user_id: SHARED.id, created_by: null }).execute();
    registry.register({ userId: SHARED.id, username: SHARED.username, resolvable: true });

    const repo = await ctx.repositoryManager.registerRepository(REPO_PATH);
    repositoryId = repo.id;
    await ctx.db
      .updateTable('repositories')
      .set({ shared_account_user_id: SHARED.id })
      .where('id', '=', repositoryId)
      .execute();

    const service = new SessionOwnershipConversionService({
      db: ctx.db,
      getAuthMode: () => serverConfig.AUTH_MODE,
      sharedAccountRegistry: registry,
      getBoundSharedAccountUserId: (id) => ctx.repositoryManager.getSharedAccountUserId(id),
      findSession: async (id) =>
        ctx.sessionManager.getSession(id) ?? (await ctx.sessionManager.getPersistedSession(id)),
      isSessionLive: (id) => ctx.sessionManager.getSession(id) !== undefined,
      pauseSession: (id) => ctx.sessionManager.pauseSession(id),
      resumeSession: (id) => ctx.sessionManager.resumeSessionAsConversionContinuation(id),
      acquireLifecycleLock: (id) => ctx.sessionManager.acquireSessionLifecycleLock(id),
      releaseLifecycleLock: (id) => ctx.sessionManager.releaseSessionLifecycleLock(id),
      publishPausedSession: (id) => ctx.sessionManager.publishPersistedSessionAsPaused(id),
      resolveUsername: async () => TEST_AUTH_USER.username,
      // No second OS account here; the carry-over is covered by the server's own tests.
      carryOverConversations: async () => ({ sdkSessionIds: new Map(), remove: async () => {} }),
      deliverWorkerMessage: (id, workerId, content) => ctx.sessionManager.deliverWorkerMessageOnce(id, workerId, content),
      wasPreparePromptSent: () => false,
      conditionalWakeups: ctx.conditionalWakeupManager,
      bootstrapSafeDirectory: async () => {},
    });
    // The caller is TEST_AUTH_USER: ctx.userMode authenticates as the process user.
    app = await createTestApp({
      ...ctx,
      userMode: new SingleUserMode(createMockPtyProvider(), TEST_AUTH_USER),
      sessionOwnershipConversionService: service,
    });
  });

  afterEach(async () => {
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
    Bun.spawnSync(['rm', '-rf', testHome]);
    if (originalHome !== undefined) {
      process.env.AGENT_CONSOLE_HOME = originalHome;
    } else {
      delete process.env.AGENT_CONSOLE_HOME;
    }
  });

  it("converts the caller's own worktree session: 200, converted, shared owner on the wire and in the row", async () => {
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);

    const res = await convert(sessionId);

    expect(res.status).toBe(200);
    const body = (await res.json()) as ConvertBody;
    expect(body.outcome).toBe('converted');
    expect(body.session.id).toBe(sessionId);
    expect(body.session.createdBy).toBe(SHARED.id);
    expect(body.session.isShared).toBe(true);

    const row = await readRow(sessionId);
    expect(row.created_by).toBe(SHARED.id);
    expect(row.initiated_by).toBe(TEST_AUTH_USER.id);
  });

  it("refuses a caller who is not the session's owner with 403 and leaves the row unchanged", async () => {
    const sessionId = await createWorktreeSession(OTHER.id);

    const res = await convert(sessionId);

    expect(res.status).toBe(403);
    expect((await readRow(sessionId)).created_by).toBe(OTHER.id);
  });

  it('refuses a quick session with 400', async () => {
    const quick = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: '/test/path', agentId: CLAUDE_CODE_AGENT_ID },
      { createdBy: TEST_AUTH_USER.id },
    );

    const res = await convert(quick.id);

    expect(res.status).toBe(400);
    expect((await readRow(quick.id)).created_by).toBe(TEST_AUTH_USER.id);
  });

  it('refuses an already-shared session with 409 and the session_already_shared code', async () => {
    // The caller must be the exact owner for check 3 to be reached, so the
    // caller's own id is registered as a shared account for this case.
    registry.register({ userId: TEST_AUTH_USER.id, username: TEST_AUTH_USER.username, resolvable: true });
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);

    const res = await convert(sessionId);

    expect(res.status).toBe(409);
    const body = (await res.json()) as ConvertBody;
    expect(body.code).toBe('session_already_shared');
    expect((await readRow(sessionId)).created_by).toBe(TEST_AUTH_USER.id);
  });
});
