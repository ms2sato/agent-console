/**
 * Client-Server Boundary Test: a terminal agent worker's model override changed
 * after creation (Issue #2410).
 *
 * Real chain: HTTP PATCH -> real route and writer -> the server's real
 * `onSessionUpdated` broadcast on `/ws/app` (`setupWebSocketRoutes`) -> the
 * frame's JSON text -> `AppServerMessageSchema`, the parser the client uses.
 * The recording socket stands in for the network only.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as v from 'valibot';
import { Hono } from 'hono';
import { defineWebSocketHelper, WSContext, type WSEvents } from 'hono/ws';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
  createTestApp,
} from '@agent-console/server/src/__tests__/test-utils';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';
import { setupWebSocketRoutes } from '@agent-console/server/src/websocket/routes';
import { AppServerMessageSchema, type AgentWorker } from '@agent-console/shared';

describe('Client-Server Boundary: terminal agent model override (Issue #2410)', () => {
  let ctx: AppContext;
  let frames: string[];

  beforeEach(async () => {
    await setupTestEnvironment();
    ctx = await createTestContext({ ptyProvider: createMockPtyProvider(), assertSpawnCwdFn: async () => {} });
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  /** Connect one recording client to the real `/ws/app` route, guards included. */
  async function connectAppClient(): Promise<void> {
    frames = [];
    let events: WSEvents | undefined;
    const upgradeWebSocket = defineWebSocketHelper((_c, routeEvents) => {
      events = routeEvents;
      return new Response();
    });
    const wsApp = new Hono();
    await setupWebSocketRoutes(wsApp, upgradeWebSocket, ctx);
    await wsApp.request('/ws/app');
    if (!events?.onOpen) throw new Error('/ws/app did not reach the upgrade');
    events.onOpen(
      new Event('open'),
      new WSContext({
        send: (data) => {
          if (typeof data === 'string') frames.push(data);
        },
        close: () => {},
        readyState: 1,
        raw: {},
      }),
    );
  }

  /** The agent worker in the newest `session-updated` frame, parsed as the client parses it. */
  function lastBroadcastAgentWorker(): AgentWorker {
    const parsed = frames
      .map((frame) => v.parse(AppServerMessageSchema, JSON.parse(frame)))
      .filter((message) => message.type === 'session-updated')
      .at(-1);
    if (!parsed) throw new Error('no session-updated frame');
    const worker = parsed.session.workers.find((w) => w.type === 'agent');
    if (worker?.type !== 'agent') throw new Error('no agent worker in the frame');
    return worker;
  }

  it('delivers the changed value, and its clearing, through /ws/app', async () => {
    const owner = await ctx.userRepository.upsertByOsUid(64410, 'owner-2410', '/home/owner-2410');
    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: '/test/path', agentId: CLAUDE_CODE_AGENT_ID },
      { createdBy: owner.id },
    );
    const workerId = session.workers.find((w) => w.type === 'agent')!.id;
    const app = await createTestApp(ctx);
    await connectAppClient();
    const patch = (body: unknown) =>
      app.request(`/api/sessions/${session.id}/workers/${workerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect((await patch({ model: 'opus-x' })).status).toBe(200);
    expect(lastBroadcastAgentWorker().model).toBe('opus-x');

    expect((await patch({ model: null })).status).toBe(200);
    expect(lastBroadcastAgentWorker()).not.toHaveProperty('model');
  });
});
