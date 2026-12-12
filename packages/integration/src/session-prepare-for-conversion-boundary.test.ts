/**
 * Client-Server Boundary Test: the prepare step before a conversion to a shared
 * session, `Session.prepareForConversion`.
 *
 * Spec: docs/design/shared-orchestrator-session.md, "Preparing".
 *
 * Exercises the real chain:
 *   real HTTP POST / DELETE /api/sessions/:id/convert-to-shared/prepare
 *     -> real route, auth, ConversionPrepareService and lifecycle lock, wired by
 *        `createTestContext` as production wires them
 *     -> real delivery of the message to the worker's PTY
 *     -> real ActivityDetector -> the real global activity callback that
 *        `setupWebSocketRoutes` registers
 *     -> real app-socket broadcast (the frame a browser receives)
 *     -> `AppServerMessageSchema.safeParse` (the client's parser)
 *     -> the client's `useSessionState` handlers
 *
 * Recorded proxies (pre-pr-completeness.md Q13): AUTH_MODE is flipped to
 * 'multi-user' on `serverConfig` while the caller is authenticated by
 * SingleUserMode; the PTY provider is the mock one, and its output stands in for
 * the agent's; the socket is a capturing stub, not a network one.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
// Before every import whose graph reaches `fs`: what is loaded ahead of it keeps the real one.
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { Hono } from 'hono';
import type { WSContext } from 'hono/ws';
import { act, cleanup, renderHook } from '@testing-library/react';
import * as v from 'valibot';
import {
  AppServerMessageSchema,
  type AppServerMessage,
  type PrepareForConversionResponse,
  type Session,
} from '@agent-console/shared';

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
import { setupWebSocketRoutes } from '@agent-console/server/src/websocket/routes';
import { SingleUserMode } from '@agent-console/server/src/services/user-mode';
import { SharedAccountRegistry } from '@agent-console/server/src/services/shared-account-registry';
import { serverConfig } from '@agent-console/server/src/lib/server-config';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';
import { useSessionState } from '@agent-console/client/src/hooks/useSessionState';

const REPO_PATH = '/test/repo-prepare';
const WORKTREE_PATH = '/test/repo-prepare-wt';
const SHARED = { id: 'shared-account', username: 'shared-account', homeDir: '/home/shared-account' };

type SocketHandlers = { onOpen: (event: unknown, ws: WSContext) => void };

describe('Client-Server Boundary: prepare for conversion', () => {
  const originalAuthMode = serverConfig.AUTH_MODE;
  let ctx: AppContext;
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let ptyFactory: ReturnType<typeof createMockPtyFactory>;
  /** Every frame the app socket received, as sent. */
  let frames: string[];

  beforeEach(async () => {
    await setupTestEnvironment();
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
    setupMemfs({
      [`${REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      [`${WORKTREE_PATH}/.keep`]: '',
    });

    const registry = SharedAccountRegistry.createDisabled();
    ptyFactory = createMockPtyFactory();
    ctx = await createTestContext({
      ptyProvider: ptyFactory.provider,
      readiness: { minOutputBytes: 1, settleMs: 10, capMs: 2_000 },
      sharedAccountRegistry: registry,
      assertSpawnCwdFn: async () => {},
    });

    await ensureTestAuthUser(ctx.db);
    const now = new Date().toISOString();
    await ctx.db
      .insertInto('users')
      .values({ id: SHARED.id, os_uid: null, username: SHARED.username, home_dir: SHARED.homeDir, created_at: now, updated_at: now })
      .execute();
    await ctx.db.insertInto('shared_accounts').values({ user_id: SHARED.id, created_by: null }).execute();
    registry.register({ userId: SHARED.id, username: SHARED.username, resolvable: true });

    const repo = await ctx.repositoryManager.registerRepository(REPO_PATH);
    await ctx.db.updateTable('repositories').set({ shared_account_user_id: SHARED.id }).where('id', '=', repo.id).execute();
    const session = await ctx.sessionManager.createSession(
      { type: 'worktree', locationPath: WORKTREE_PATH, repositoryId: repo.id, worktreeId: 'wt-1', agentId: CLAUDE_CODE_AGENT_ID },
      { createdBy: TEST_AUTH_USER.id },
    );
    sessionId = session.id;

    app = await createTestApp({ ...ctx, userMode: new SingleUserMode(createMockPtyProvider(), TEST_AUTH_USER) });

    // The real socket routes: they register the broadcasts and the activity callback.
    let appSocket: ((c: unknown) => SocketHandlers) | undefined;
    const upgradeWebSocket = (factory: (c: unknown) => SocketHandlers) => {
      appSocket ??= factory;
      return async () => {};
    };
    await setupWebSocketRoutes(new Hono(), upgradeWebSocket as unknown as Parameters<typeof setupWebSocketRoutes>[1], ctx);
    frames = [];
    appSocket!({}).onOpen({}, { send: (data: string) => frames.push(data), close: () => {}, readyState: 1 } as unknown as WSContext);
    await until(() => frames.some((frame) => frame.includes('sessions-sync')));
  });

  let sessionId: string;

  afterEach(async () => {
    cleanup();
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  async function until(condition: () => boolean, ms = 8_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!condition() && Date.now() < deadline) await Bun.sleep(20);
    expect(condition()).toBe(true);
  }

  /** The client's parser over every received frame. A frame it rejects fails the test. */
  function parsed(): AppServerMessage[] {
    return frames.map((frame) => {
      const result = v.safeParse(AppServerMessageSchema, JSON.parse(frame));
      if (!result.success) {
        if ((JSON.parse(frame) as { type?: string }).type === 'schema-version') return null;
        throw new Error(`the client would drop this frame: ${frame}`);
      }
      return result.output;
    }).filter((message) => message !== null);
  }

  /** The session as the client's state holds it after every frame so far. */
  function clientSession(): Session | undefined {
    const hook = renderHook(() => useSessionState());
    for (const message of parsed()) {
      act(() => {
        const state = hook.result.current;
        if (message.type === 'sessions-sync') state.handleSessionsSync(message.sessions, message.activityStates);
        else if (message.type === 'session-updated') state.handleSessionUpdated(message.session);
        else if (message.type === 'session-paused') state.handleSessionPaused(message.session);
      });
    }
    const session = hook.result.current.sessions.find((s) => s.id === sessionId);
    hook.unmount();
    return session;
  }

  const prepareOf = () => clientSession()?.prepareForConversion;
  const call = async (method: 'POST' | 'DELETE', suffix = '') => {
    const res = await app.request(`/api/sessions/${sessionId}/convert-to-shared/prepare${suffix}`, { method });
    return { status: res.status, body: (await res.json()) as PrepareForConversionResponse & { code?: string } };
  };

  it('reaches the client when created, when ready, and when removed', async () => {
    const pty = ptyFactory.instances.at(-1)!;
    expect(prepareOf()).toBeNull();

    const prepared = await call('POST');

    expect(prepared.status).toBe(200);
    const workerId = prepared.body.prepareForConversion!.workerId;
    expect(pty.writtenData.join('')).toContain('About the conversion of this session');
    expect(prepareOf()).toEqual({ ...prepared.body.prepareForConversion!, ready: false });

    // The agent works on the submitted message, then falls silent. Output before
    // the Enter keystroke reads as the echo of typing and is not activity.
    await until(() => pty.writtenData.at(-1) === '\r');
    for (let i = 0; i < 40; i++) pty.simulateData('working...');
    await until(() => prepareOf()?.ready === true);
    expect(parsed().some((m) => m.type === 'worker-activity' && m.workerId === workerId && m.activityState === 'active')).toBe(true);

    expect((await call('DELETE')).body).toEqual({ prepareForConversion: null });
    await until(() => prepareOf() === null);
  }, 20_000);

  it('a count change reaches the client', async () => {
    await call('POST');

    const wakeup = ctx.conditionalWakeupManager.createWakeup({
      sessionId,
      workerId: 'w',
      intervalSeconds: 600,
      conditionScript: 'false',
      onTrueMessage: 'done',
    });
    expect(prepareOf()?.wakeupCount).toBe(1);
    await ctx.conditionalWakeupManager.deleteWakeup(wakeup.id);
    await until(() => prepareOf()?.wakeupCount === 0);
  });

  it('a prepare under a conversion lock is a 409, and nothing reaches the client', async () => {
    ctx.sessionManager.acquireSessionLifecycleLock(sessionId);

    for (const [method, suffix] of [['POST', ''], ['POST', '/remind'], ['DELETE', '']] as const) {
      const res = await call(method, suffix);
      expect(res).toMatchObject({ status: 409, body: { code: 'session_conversion_conflict' } });
    }
    ctx.sessionManager.releaseSessionLifecycleLock(sessionId);
    expect(prepareOf()).toBeNull();
  });

  it('a paused session is refused with 400, and a remind with no prepare with 409', async () => {
    expect(await call('POST', '/remind')).toMatchObject({ status: 409, body: { code: 'conversion_prepare_failed' } });
    await ctx.sessionManager.pauseSession(sessionId);

    expect((await call('POST')).status).toBe(400);
    expect(prepareOf()).toBeNull();
  });
});
