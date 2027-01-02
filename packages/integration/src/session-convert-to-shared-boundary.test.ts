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
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
// Before every import whose graph reaches `fs`: what is loaded ahead of it keeps the real one.
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import * as path from 'path';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import { randomUUID } from 'crypto';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
  createTestApp,
  ensureTestAuthUser,
  TEST_AUTH_USER,
} from '@agent-console/server/src/__tests__/test-utils';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { createMockPtyFactory, createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { queueConversionMessage } from '@agent-console/server/src/services/conversion-message-queue';
import { composeConversionCompleteMessage } from '@agent-console/server/src/services/conversion-prompts';
import { SessionOwnershipConversionService } from '@agent-console/server/src/services/session-ownership-conversion-service';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { SharedAccountRegistry } from '@agent-console/server/src/services/shared-account-registry';
import { serverConfig } from '@agent-console/server/src/lib/server-config';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';
import { ConversationCarryOverError } from '@agent-console/server/src/services/conversation-carry-over';
import type { LiveConversation } from '@agent-console/server/src/services/claude-live-session';
import { ConversionFailedError, convertSessionToShared } from '@agent-console/client/src/lib/api';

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
  let ptyFactory: ReturnType<typeof createMockPtyFactory>;
  /** When set, the carry-over fails with this reason. */
  let carryOverFailure: string | null;
  /** When set, a paused session cannot be resumed. */
  let resumeFails: boolean;
  /** Contents of the messages the conversion stored for an agent. */
  let sentMessages: string[];
  /** What the resumed CLI has recorded about its conversation, and how often that was read. */
  let cliRecord: LiveConversation;
  let cliLooks: number;
  /** Settles what the conversion still does after its resume returned. */
  let afterResume: Promise<void>;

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
    ptyFactory = createMockPtyFactory();
    sentMessages = [];
    carryOverFailure = null;
    resumeFails = false;
    cliRecord = { kind: 'live', sessionId: 'conversation', process: '1:1' };
    cliLooks = 0;
    afterResume = Promise.resolve();
    ctx = await createTestContext({
      // No real CLI here: the look at its record is answered by the test.
      conversionTrustHold: {
        canLook: async () => true,
        readConfigDir: async () => ({ ok: true, dir: '/cfg' }),
        readLive: async () => {
          cliLooks += 1;
          return cliRecord;
        },
        // Below the pause between the outputs `until` produces.
        quietMs: 5,
      },
      ptyProvider: ptyFactory.provider,
      // Production constants wait seconds for a real CLI's output.
      readiness: { minOutputBytes: 1, settleMs: 10, capMs: 2_000 },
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
      pauseSession: (id) => ctx.sessionManager.pauseSession(id, 'user'),
      resumeSession: async (id) => (resumeFails ? null : ctx.sessionManager.resumeSessionAsConversionContinuation(id)),
      acquireLifecycleLock: (id) => ctx.sessionManager.acquireSessionLifecycleLock(id),
      releaseLifecycleLock: (id) => ctx.sessionManager.releaseSessionLifecycleLock(id),
      publishPausedSession: (id) => ctx.sessionManager.publishPersistedSessionAsPaused(id),
      resolveUsername: async () => TEST_AUTH_USER.username,
      // No second OS account here; the carry-over is covered by the server's own tests.
      carryOverConversations: async (input) => {
        if (carryOverFailure !== null) throw new ConversationCarryOverError(carryOverFailure);
        return {
          sdkSessionIds: new Map(input.workers.map((w) => [w.id, w.sdkSessionId])),
          remove: async () => {},
          keep: () => afterResume,
        };
      },
      resolveClaudeDirectories: async () => ({}),
      refuseUnresolvableConversations: async () => {},
      findUncarriableReason: () => null,
      getAgentPtyPid: () => null,
      readLiveConversations: async () => new Map(),
      confirmLiveConversations: async () => {},
      countLiveProcesses: () => 0,
      queueAgentMessage: (sessionId, workerId, content) =>
        queueConversionMessage(
          {
            resolvePausedMessageTarget: (id) => ctx.sessionManager.resolvePausedMessageTarget(id),
            sendMessage: (params) => {
              sentMessages.push(params.content);
              return ctx.interSessionMessageService.sendMessage(params);
            },
            deliverWorkerNotification: (s, w, params, options) =>
              ctx.sessionManager.deliverWorkerNotification(s, w, params, options),
            discardDeferredNotifications: (id, sourceId) => ctx.sessionManager.discardDeferredNotifications(id, sourceId),
            removeMessageFile: (file) => fsPromises.rm(file, { force: true }),
          },
          sessionId,
          workerId,
          content,
        ),
      preparedWorkerId: (id) => ctx.conversionPrepareState.recipient(id),
      endPrepare: (id) => ctx.conversionPrepareState.remove(id),
      markPrepareEnding: (id) => ctx.conversionPrepareState.markEnding(id),
      conditionalWakeups: ctx.conditionalWakeupManager,
      bootstrapSafeDirectory: async () => ({ added: false }),
      removeSafeDirectory: async () => {},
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

  /** Waits for `condition`, producing output on the PTY meanwhile as a running CLI would. */
  async function until(pty: () => ReturnType<typeof createMockPtyFactory>['instances'][number] | undefined, condition: () => boolean) {
    for (let i = 0; i < 300 && !condition(); i++) {
      pty()?.simulateData('.');
      await Bun.sleep(20);
    }
    expect(condition()).toBe(true);
  }

  it('delivers the completion message to the resumed agent, and Restart All continues the same conversation and injects nothing', async () => {
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);
    const { sdk_session_id: conversationId } = await ctx.db
      .selectFrom('workers')
      .select('sdk_session_id')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'agent')
      .executeTakeFirstOrThrow();
    expect(conversationId).not.toBeNull();
    const spawnedBefore = ptyFactory.instances.length;
    // The CLI is up but has not started the conversation, as at its folder-trust prompt.
    cliRecord = { kind: 'none' };

    const res = await convert(sessionId);
    expect(((await res.json()) as ConvertBody).outcome).toBe('converted');

    const resumed = () => ptyFactory.instances[spawnedBefore];
    const typed = (pty: ReturnType<typeof resumed>) => pty?.writtenData.join('') ?? '';
    await until(resumed, () => cliLooks >= 2);
    expect(typed(resumed())).toContain(`--resume '${conversationId}'`);
    expect(typed(resumed())).not.toContain('About the conversion');

    cliRecord = { kind: 'live', sessionId: 'conversation', process: '1:1' };
    await until(resumed, () => typed(resumed()).includes('About the conversion of this session'));
    expect(sentMessages).toEqual([composeConversionCompleteMessage(SHARED.username)]);

    const spawnedBeforeRestart = ptyFactory.instances.length;
    await ctx.sessionManager.restartAllAgentWorkers({ kind: 'all' });

    const restarted = () => ptyFactory.instances[spawnedBeforeRestart];
    await until(restarted, () => typed(restarted()).includes(`--resume '${conversationId}'`));
    // Long enough for a queued message to have been flushed at this readiness setting.
    await Bun.sleep(200);
    expect(ptyFactory.instances).toHaveLength(spawnedBeforeRestart + 1);
    expect(typed(restarted())).not.toContain('About the conversion');
    expect(typed(restarted())).not.toContain('conversion is complete');
    expect(sentMessages).toHaveLength(1);
  }, 15_000);

  it('sends no reminder into the converted session for a prepare that had no reply, only the completion message', async () => {
    const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);
    const workerId = ctx.sessionManager.getSession(sessionId)!.workers.find((w) => w.type === 'agent')!.id;
    ctx.conversionPrepareState.begin(sessionId, workerId);
    ctx.conversionPrepareState.publish(sessionId);
    const messages = spyOn(ctx.interSessionMessageService, 'sendMessage');
    // Holds the conversion open after its resume, long enough for a reminder to have gone out.
    const gate = Promise.withResolvers<void>();
    afterResume = gate.promise;
    const spawnedBefore = ptyFactory.instances.length;
    const resumed = () => ptyFactory.instances[spawnedBefore];
    const typed = () => resumed()?.writtenData.join('') ?? '';
    try {
      const response = convert(sessionId);
      await until(resumed, () => typed().includes('About the conversion of this session'));
      // Past the settle pause after the digest, with the readiness gate long resolved.
      for (let i = 0; i < 60; i++) await Bun.sleep(20);
      gate.resolve();
      expect(((await (await response).json()) as ConvertBody).outcome).toBe('converted');

      expect(messages.mock.calls.map(([params]) => params.content)).toEqual([
        composeConversionCompleteMessage(SHARED.username),
      ]);
      expect(typed().split('About the conversion of this session')).toHaveLength(2);
      expect(ctx.conversionPrepareState.recipient(sessionId)).toBeNull();
    } finally {
      gate.resolve();
      messages.mockRestore();
    }
  }, 15_000);

  for (const running of [true, false]) {
    it(`reports a conversion that did not complete to the client's parser, with its reason and runningAsPreviousOwner ${running}`, async () => {
      const sessionId = await createWorktreeSession(TEST_AUTH_USER.id);
      carryOverFailure = 'the disk is full';
      resumeFails = !running;
      // The client's own request and parsing, answered by the real route.
      const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(async (input: string | URL | Request, init?: RequestInit) => app.request(input, init), {
          preconnect: globalThis.fetch.preconnect,
        }),
      );
      try {
        const err = await convertSessionToShared(sessionId).then(
          () => null,
          (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(ConversionFailedError);
        expect(err).toMatchObject({ status: 409, code: 'conversion_not_completed', runningAsPreviousOwner: running });
        expect((err as ConversionFailedError).message).toContain('the disk is full');
      } finally {
        fetchSpy.mockRestore();
      }
    });
  }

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
