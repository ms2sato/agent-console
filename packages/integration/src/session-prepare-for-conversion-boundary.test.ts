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
 *     -> the client's `lib/app-websocket` parse and `useAppWsEvent` dispatch
 *     -> the client's `useSessionState` handlers
 *
 * Recorded proxies (pre-pr-completeness.md Q13): AUTH_MODE is flipped to
 * 'multi-user' on `serverConfig` while the caller is authenticated by
 * SingleUserMode; the PTY provider is the mock one, and its output stands in for
 * the agent's; the server's socket is a capturing stub and the client's is
 * `MockWebSocket`, with no network between them.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
// Before every import whose graph reaches `fs`: what is loaded ahead of it keeps the real one.
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { Hono } from 'hono';
import { defineWebSocketHelper, WSContext, type WSEvents } from 'hono/ws';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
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
import { useAppWsEvent } from '@agent-console/client/src/hooks/useAppWs';
import { subscribe, _reset as resetAppWebSocket } from '@agent-console/client/src/lib/app-websocket';
import { MockWebSocket, installMockWebSocket } from '@agent-console/client/src/test/mock-websocket';

const REPO_PATH = '/test/repo-prepare';
const WORKTREE_PATH = '/test/repo-prepare-wt';
const SHARED = { id: 'shared-account', username: 'shared-account', homeDir: '/home/shared-account' };

describe('Client-Server Boundary: prepare for conversion', () => {
  const originalAuthMode = serverConfig.AUTH_MODE;
  let ctx: AppContext;
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let ptyFactory: ReturnType<typeof createMockPtyFactory>;
  /** Every frame the app socket received, as sent. */
  let frames: string[];
  let disconnect: () => void;
  let restoreWebSocket: () => void;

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
    let events: WSEvents | undefined;
    const upgradeWebSocket = defineWebSocketHelper((_c, connected) => {
      events = connected;
      return new Response(null);
    });
    const socketApp = new Hono();
    await setupWebSocketRoutes(socketApp, upgradeWebSocket, ctx);
    await socketApp.request('/ws/app');
    frames = [];
    const socket = new WSContext({
      send: (data) => {
        if (typeof data === 'string') frames.push(data);
      },
      close: () => {},
      readyState: 1,
    });
    events!.onOpen!(new Event('open'), socket);
    disconnect = () => events!.onClose?.(new CloseEvent('close'), socket);
    await until(() => frames.some((frame) => frame.includes('sessions-sync')));
    restoreWebSocket = installMockWebSocket();
  });

  let sessionId: string;

  afterEach(async () => {
    cleanup();
    resetAppWebSocket();
    restoreWebSocket();
    disconnect();
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
    try {
      await shutdownAppContext(ctx);
    } finally {
      await cleanupTestEnvironment();
    }
  });

  async function until(condition: () => boolean, ms = 8_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!condition() && Date.now() < deadline) await Bun.sleep(20);
    expect(condition()).toBe(true);
  }

  /**
   * Feed every frame received so far through a fresh client: its socket
   * handler, its parser, its dispatcher and its session state. A frame the
   * client drops fails the test.
   */
  function deliverToClient(): { session: Session | undefined; messages: AppServerMessage[] } {
    resetAppWebSocket();
    const messages: AppServerMessage[] = [];
    const hook = renderHook(() => {
      const state = useSessionState();
      useAppWsEvent({
        onSessionsSync: state.handleSessionsSync,
        onSessionUpdated: state.handleSessionUpdated,
        onSessionPaused: state.handleSessionPaused,
      });
      return state;
    });
    const unsubscribe = subscribe((message) => messages.push(message));
    const ws = MockWebSocket.getLastInstance()!;
    act(() => {
      ws.simulateOpen();
      for (const frame of frames) ws.simulateMessage(frame);
    });
    // The version frame is consumed by the client itself; every other one is forwarded.
    expect(messages.length).toBe(frames.filter((frame) => !frame.includes('"type":"schema-version"')).length);
    const session = hook.result.current.sessions.find((s) => s.id === sessionId);
    unsubscribe();
    hook.unmount();
    return { session, messages };
  }

  const prepareOf = () => deliverToClient().session?.prepareForConversion;

  /** Every non-null preparation of the session that the client was told after its first `from` messages. */
  function preparationsSince(from: number): unknown[] {
    return deliverToClient()
      .messages.slice(from)
      .flatMap((message) => {
        if (message.type === 'sessions-sync') return message.sessions;
        if (message.type === 'session-updated' || message.type === 'session-paused') return [message.session];
        return [];
      })
      .filter((session) => session.id === sessionId && session.prepareForConversion !== null)
      .map((session) => session.prepareForConversion);
  }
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

    // The terminal shows the message, and its Enter follows. The agent then works on it
    // and falls silent. Output before the Enter keystroke reads as the echo of typing
    // and is not activity.
    pty.simulateData('the request, as the terminal shows it');
    await until(() => pty.writtenData.at(-1) === '\r');
    for (let i = 0; i < 40; i++) pty.simulateData('working...');
    await until(() => prepareOf()?.ready === true);
    expect(
      deliverToClient().messages.some(
        (m) => m.type === 'worker-activity' && m.workerId === workerId && m.activityState === 'active',
      ),
    ).toBe(true);

    expect((await call('DELETE')).body).toEqual({ prepareForConversion: null });
    await until(() => prepareOf() === null);
  }, 20_000);

  it('a count change reaches the client', async () => {
    await call('POST');

    const wakeup = await ctx.conditionalWakeupManager.createWakeup({
      sessionId,
      workerId: 'w',
      intervalSeconds: 600,
      conditionScript: 'false',
      onTrueMessage: 'done',
      ownerUserId: ctx.sessionManager.getSession(sessionId)?.createdBy,
    });
    expect(prepareOf()?.wakeupCount).toBe(1);
    await ctx.conditionalWakeupManager.deleteWakeup(wakeup.id);
    await until(() => prepareOf()?.wakeupCount === 0);
  });

  it('a prepare under a conversion lock is a 409, and nothing reaches the client', async () => {
    ctx.sessionManager.acquireSessionLifecycleLock(sessionId);
    const before = deliverToClient().messages.length;

    for (const [method, suffix] of [['POST', ''], ['POST', '/remind'], ['DELETE', '']] as const) {
      const res = await call(method, suffix);
      expect(res).toMatchObject({ status: 409, body: { code: 'session_conversion_conflict' } });
    }
    ctx.sessionManager.releaseSessionLifecycleLock(sessionId);
    await Bun.sleep(50);
    expect(preparationsSince(before)).toEqual([]);
    expect(prepareOf()).toBeNull();
  });

  it('a paused session is refused with 400, and a remind with no prepare with 409', async () => {
    const before = deliverToClient().messages.length;
    expect(await call('POST', '/remind')).toMatchObject({ status: 409, body: { code: 'conversion_prepare_failed' } });
    await ctx.sessionManager.pauseSession(sessionId, 'user');

    expect((await call('POST')).status).toBe(400);
    await Bun.sleep(50);
    expect(preparationsSince(before)).toEqual([]);
    expect(prepareOf()).toBeNull();
  });
});
