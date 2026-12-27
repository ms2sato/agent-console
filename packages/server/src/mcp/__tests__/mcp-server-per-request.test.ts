/**
 * Request handling of `/mcp`: one server and one transport per HTTP request
 * (docs/design/self-worktree-delegation.md, "Request handling").
 *
 * Drives the real `createMcpApp` route, the real SDK server and the real SDK
 * transport. Only the dependencies behind `list_todos` are fakes: its todo
 * read is held by a gate, so calls can be kept in flight and released in a
 * chosen order, and it records the caller identity the tool body sees.
 *
 * Every wait goes through `bounded`, so a request that is never answered fails
 * the test instead of hanging it.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Hono } from 'hono';
import type { Todo } from '@agent-console/shared';
import { createMcpApp, type McpDependencies } from '../mcp-server.js';
import { McpTokenRegistry, getMcpCallerIdentity, type McpCallerIdentity } from '../mcp-auth.js';
import { MCP_SERVER_INSTRUCTIONS } from '../server-instructions.js';

const WAIT_MS = 2000;

async function bounded<T>(promise: T | Promise<T>, label: string, ms: number = WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface Gate {
  entered: Promise<void>;
  markEntered: () => void;
  released: Promise<void>;
  release: () => void;
}

function createGate(): Gate {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, markEntered, released, release };
}

interface Caller {
  identity: McpCallerIdentity;
  token: string;
}

interface SeenCall {
  requestedSessionId: string | undefined;
  identity: McpCallerIdentity | null;
}

interface RpcResponse {
  id?: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
    instructions?: string;
    tools?: Array<{ name: string }>;
  };
  error?: { code: number; message: string };
}

const CREATED_AT = '2026-01-01T00:00:00.000Z';

function todoOf(sessionId: string): Todo {
  return {
    id: `todo-of-${sessionId}`,
    kind: 'action',
    scope: 'session',
    title: 'title',
    body: '',
    sessionId,
    createdBy: { workerId: 'worker' },
    assigneeUserId: null,
    status: 'open',
    resolutionText: null,
    resolvedByUserId: null,
    resolvedByWorkerId: null,
    resolvedAt: null,
    commentCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

function setup() {
  const registry = new McpTokenRegistry();
  const gates = new Map<string, Gate>();
  const seen: SeenCall[] = [];
  const owners = new Map<string, string>();

  const sessionManager: Pick<McpDependencies['sessionManager'], 'getSession'> = {
    getSession: (sessionId) => ({
      type: 'quick',
      id: sessionId,
      locationPath: '/tmp',
      status: 'active',
      activationState: 'running',
      createdAt: CREATED_AT,
      createdBy: owners.get(sessionId),
      workers: [],
      isShared: false,
      recoveryState: 'healthy',
      prepareForConversion: null,
    }),
  };
  const todoRepository: Pick<NonNullable<McpDependencies['todoRepository']>, 'list' | 'listActivitiesForTodos'> = {
    list: async (filter) => {
      const gate = gates.get(filter.sessionId ?? '');
      if (gate) {
        gate.markEntered();
        await gate.released;
      }
      seen.push({ requestedSessionId: filter.sessionId, identity: getMcpCallerIdentity() });
      return [todoOf(filter.sessionId ?? '')];
    },
    listActivitiesForTodos: async () => new Map(),
  };

  const app: Hono = createMcpApp({
    sessionManager,
    todoRepository,
    mcpTokenRegistry: registry,
    mcpAuthMode: 'enforce',
  } as McpDependencies);

  const addCaller = (name: string): Caller => {
    const identity = { sessionId: `session-${name}`, workerId: `worker-${name}`, userId: `user-${name}` };
    owners.set(identity.sessionId, identity.userId);
    return { identity, token: registry.mint(identity) };
  };
  const hold = (caller: Caller): Gate => {
    const gate = createGate();
    gates.set(caller.identity.sessionId, gate);
    return gate;
  };

  return { app, seen, addCaller, hold };
}

function post(app: Hono, caller: Caller, body: unknown, headers: Record<string, string> = {}) {
  return app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${caller.token}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const listTodos = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'list_todos', arguments: {} },
});

const toolsList = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list' });

const initialize = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
});

async function answerOf(pending: Response | Promise<Response>, label: string): Promise<RpcResponse> {
  const res = await bounded(pending, label);
  expect(res.status).toBe(200);
  return (await bounded(res.json(), `${label} body`)) as RpcResponse;
}

function todoIdsOf(response: RpcResponse): string[] {
  const text = response.result?.content?.[0]?.text ?? '';
  return (JSON.parse(text) as { todos: Array<{ id: string }> }).todos.map((todo) => todo.id);
}

describe('MCP request handling: one server and transport per request', () => {
  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  describe('concurrent calls with the same request id', () => {
    let ctx: ReturnType<typeof setup>;
    beforeEach(() => {
      ctx = setup();
    });

    async function twoCallsInFlight(releaseOrder: 'first-caller-last' | 'first-caller-first') {
      const first = ctx.addCaller('a');
      const second = ctx.addCaller('b');
      const firstGate = ctx.hold(first);
      const secondGate = ctx.hold(second);

      const firstPending = post(ctx.app, first, listTodos(1));
      await bounded(firstGate.entered, 'first call entered');
      const secondPending = post(ctx.app, second, listTodos(1));
      await bounded(secondGate.entered, 'second call entered');

      const order = [
        { gate: firstGate, pending: firstPending, session: first.identity.sessionId },
        { gate: secondGate, pending: secondPending, session: second.identity.sessionId },
      ];
      if (releaseOrder === 'first-caller-last') order.reverse();

      for (const { gate, pending, session } of order) {
        gate.release();
        const answer = await answerOf(pending, `answer for ${session}`);
        expect(answer.id).toBe(1);
        expect(todoIdsOf(answer)).toEqual([`todo-of-${session}`]);
      }
    }

    it('answers both when the first call is slow and the second fast', async () => {
      await twoCallsInFlight('first-caller-last');
    });

    it('answers both when the first call is fast and the second slow', async () => {
      await twoCallsInFlight('first-caller-first');
    });

    async function fiveCalls() {
      const calls = ['a', 'b', 'c', 'd', 'e'].map((name) => {
        const caller = ctx.addCaller(name);
        return { caller, gate: ctx.hold(caller) };
      });
      const inFlight = [];
      for (const { caller, gate } of calls) {
        const pending = post(ctx.app, caller, listTodos(1));
        await bounded(gate.entered, `${caller.identity.sessionId} entered`);
        inFlight.push({ caller, gate, pending });
      }
      return inFlight;
    }

    it('answers each of five concurrent calls with its own result', async () => {
      const inFlight = await fiveCalls();
      for (const { gate } of [...inFlight].reverse()) gate.release();

      await Promise.all(
        inFlight.map(async ({ caller, pending }) => {
          const answer = await answerOf(pending, `answer for ${caller.identity.sessionId}`);
          expect(todoIdsOf(answer)).toEqual([`todo-of-${caller.identity.sessionId}`]);
        }),
      );
    });

    it('runs each tool body under its own caller identity', async () => {
      const inFlight = await fiveCalls();
      for (const { gate } of [...inFlight].reverse()) gate.release();
      // Only the tool bodies are awaited: this is about identity, not answers.
      await bounded(
        (async () => {
          while (ctx.seen.length < inFlight.length) await Bun.sleep(1);
        })(),
        'all tool bodies ran',
      );

      for (const call of ctx.seen) {
        expect(call.identity?.sessionId).toBe(call.requestedSessionId);
      }
      const seenIdentities = ctx.seen.map((call) => call.identity?.workerId).sort();
      expect(seenIdentities).toEqual(inFlight.map(({ caller }) => caller.identity.workerId).sort());
    });

    it('control: answers concurrent calls with different ids', async () => {
      const first = ctx.addCaller('a');
      const second = ctx.addCaller('b');
      const firstGate = ctx.hold(first);
      const firstPending = post(ctx.app, first, listTodos(1));
      await bounded(firstGate.entered, 'first call entered');

      const secondAnswer = await answerOf(post(ctx.app, second, listTodos(2)), 'second answer');
      firstGate.release();
      const firstAnswer = await answerOf(firstPending, 'first answer');

      expect(todoIdsOf(firstAnswer)).toEqual([`todo-of-${first.identity.sessionId}`]);
      expect(todoIdsOf(secondAnswer)).toEqual([`todo-of-${second.identity.sessionId}`]);
    });

    // A cancellation notice names only a request id. This fails if the notice
    // reaches a server that holds another client's call under that id: the call
    // is aborted and never answered.
    it('still answers a call when another client cancels the same request id', async () => {
      const first = ctx.addCaller('a');
      const second = ctx.addCaller('b');
      const gate = ctx.hold(first);
      const pending = post(ctx.app, first, listTodos(1));
      await bounded(gate.entered, 'call entered');

      const cancel = await bounded(
        post(ctx.app, second, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
        'cancellation notice',
      );
      expect(cancel.status).toBe(202);
      gate.release();

      const answer = await answerOf(pending, 'answer after the cancellation notice');
      expect(todoIdsOf(answer)).toEqual([`todo-of-${first.identity.sessionId}`]);
    });
  });

  describe('request shapes', () => {
    let ctx: ReturnType<typeof setup>;
    let caller: Caller;
    beforeEach(() => {
      ctx = setup();
      caller = ctx.addCaller('a');
    });

    it('answers every request of a batch body', async () => {
      const res = await bounded(post(ctx.app, caller, [listTodos(1), toolsList(2)]), 'batch');
      expect(res.status).toBe(200);
      const answers = (await bounded(res.json(), 'batch body')) as RpcResponse[];
      expect(answers.map((answer) => answer.id).sort()).toEqual([1, 2]);
      const called = answers.find((answer) => answer.id === 1)!;
      const listed = answers.find((answer) => answer.id === 2)!;
      expect(called.error).toBeUndefined();
      expect(todoIdsOf(called)).toEqual([`todo-of-${caller.identity.sessionId}`]);
      expect(listed.error).toBeUndefined();
      expect(listed.result?.tools?.map((tool) => tool.name)).toContain('list_todos');
    });

    it('answers a notification-only body with 202', async () => {
      const res = await bounded(
        post(ctx.app, caller, { jsonrpc: '2.0', method: 'notifications/initialized' }),
        'notification',
      );
      expect(res.status).toBe(202);
    });

    it('serves initialize and then tools/call as separate requests', async () => {
      const initialized = await answerOf(post(ctx.app, caller, initialize(1)), 'initialize');
      expect(initialized.result?.instructions).toBe(MCP_SERVER_INSTRUCTIONS);

      const called = await answerOf(post(ctx.app, caller, listTodos(2)), 'tools/call');
      expect(todoIdsOf(called)).toEqual([`todo-of-${caller.identity.sessionId}`]);
    });

    it('lists every registered tool on each request', async () => {
      const registered = spyOn(McpServer.prototype, 'tool');
      spies.push(registered);

      for (const id of [1, 2]) {
        registered.mockClear();
        const listed = await answerOf(post(ctx.app, caller, toolsList(id)), 'tools/list');
        const names = registered.mock.calls.map((call) => String(call[0]));
        expect(names.length).toBeGreaterThan(0);
        expect(listed.result?.tools?.map((tool) => tool.name)).toEqual(names);
      }
    });

    it('answers an unsupported protocol version with 400', async () => {
      const res = await bounded(
        post(ctx.app, caller, toolsList(1), { 'mcp-protocol-version': '2099-01-01' }),
        'unsupported version',
      );
      expect(res.status).toBe(400);
      const body = (await bounded(res.json(), 'unsupported version body')) as RpcResponse;
      expect(body.error?.code).toBe(-32000);
    });

    for (const method of ['GET', 'DELETE']) {
      it(`answers ${method} with 405 and Allow: POST without building a server`, async () => {
        const connect = spyOn(McpServer.prototype, 'connect');
        spies.push(connect);

        const res = await bounded(
          ctx.app.request('/mcp', {
            method,
            headers: { Accept: 'text/event-stream', Authorization: `Bearer ${caller.token}` },
          }),
          method,
        );

        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('POST');
        const body = (await bounded(res.json(), `${method} body`)) as RpcResponse;
        expect(body.error?.code).toBe(-32000);
        expect(connect).not.toHaveBeenCalled();
      });
    }

    it('keeps the authentication gate in front of the 405', async () => {
      const res = await bounded(ctx.app.request('/mcp', { method: 'GET' }), 'token-less GET');
      expect(res.status).toBe(401);
    });
  });

  describe('release of the per-request server and transport', () => {
    function spyOnLifecycle() {
      const connect = spyOn(McpServer.prototype, 'connect');
      const serverClose = spyOn(McpServer.prototype, 'close');
      const transportClose = spyOn(WebStandardStreamableHTTPServerTransport.prototype, 'close');
      spies.push(connect, serverClose, transportClose);
      return () => {
        const closedServers = new Set<unknown>(serverClose.mock.contexts);
        const closedTransports = new Set<unknown>(transportClose.mock.contexts);
        return {
          connected: connect.mock.calls.length,
          openServers: connect.mock.contexts.filter((server) => !closedServers.has(server)).length,
          openTransports: connect.mock.calls.filter(([transport]) => !closedTransports.has(transport)).length,
        };
      };
    }

    it('closes both when handling the request throws', async () => {
      const ctx = setup();
      const caller = ctx.addCaller('a');
      const lifecycle = spyOnLifecycle();
      const handle = spyOn(WebStandardStreamableHTTPServerTransport.prototype, 'handleRequest')
        .mockImplementation(async () => {
          throw new Error('handling failed');
        });
      spies.push(handle);

      const res = await bounded(post(ctx.app, caller, toolsList(1)), 'throwing request');

      expect(res.status).toBe(500);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(lifecycle()).toEqual({ connected: 1, openServers: 0, openTransports: 0 });
    });

    it('leaves nothing open after 1000 requests', async () => {
      const ctx = setup();
      const caller = ctx.addCaller('a');
      const lifecycle = spyOnLifecycle();

      for (let id = 1; id <= 1000; id++) {
        const res = await bounded(post(ctx.app, caller, { jsonrpc: '2.0', id, method: 'ping' }), `ping ${id}`);
        expect(res.status).toBe(200);
        await bounded(res.json(), `ping ${id} body`);
      }

      expect(lifecycle()).toEqual({ connected: 1000, openServers: 0, openTransports: 0 });
    }, 60_000);
  });
});
