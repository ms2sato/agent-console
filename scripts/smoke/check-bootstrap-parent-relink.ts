#!/usr/bin/env bun
/**
 * Shipping-path E2E for the bootstrap's parent re-link (Issue #2629): a real
 * disposable server started three times on one data directory, a stub agent and
 * real PTYs. Nothing is billed and no AI CLI is needed.
 *
 * Invocation: bun scripts/smoke/check-bootstrap-parent-relink.ts
 *
 * Start 1 registers the stub agent. Start 2 applies a config with one parent and
 * one child, then the parent session is deleted. Start 3 creates the parent
 * again, and the smoke checks:
 *   1. the child's stored parent link is the new parent's session and worker;
 *   2. the child receives the message, with reply instructions naming the new
 *      parent;
 *   3. a report the child sends to the session those instructions name reaches
 *      the new parent.
 *
 * The scratch directory is left in place; its path is printed.
 *
 * Exit: 0 all passed, 1 a check failed, 2 the smoke could not run.
 */
import './_env.js';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { openSmokeDatabase } from './smoke-database.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOTICE_TAG = 'internal:message';
const BANNER = 'STUB-AGENT-READY';
const REPORT_MARKER = 'relink-smoke-report';

class SetupError extends Error {}

let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`);
}

async function within(read: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await read())) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

async function waitFor(what: string, read: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  if (!(await within(read, timeoutMs))) throw new SetupError(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

function getFreePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') });
  const { port } = server;
  server.stop(true);
  if (port === undefined) throw new SetupError('no free port');
  return port;
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

/** One agent worker's WebSocket and the output it receives. Attaching activates the worker. */
async function attachWorker(baseUrl: string, sessionId: string, workerId: string) {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws/session/${sessionId}/worker/${workerId}`;
  // Bun takes request headers here; the DOM type of the constructor does not know them.
  const HeaderedWebSocket = WebSocket as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new HeaderedWebSocket(url, { headers: { Origin: baseUrl } });
  let history = '';
  let live = '';
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; data?: string };
    if (message.type === 'output') live += message.data ?? '';
    if (message.type === 'history') history = message.data ?? '';
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new SetupError(`cannot open ${url}`));
  });
  socket.send(JSON.stringify({ type: 'request-history' }));
  return { output: () => stripAnsi(history + live), close: () => socket.close() };
}

interface Link {
  id: string;
  parentSessionId: string | null;
  parentWorkerId: string | null;
}

async function main(): Promise<number> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-relink-')));
  console.log(`==> scratch root (left in place): ${root}`);
  const home = path.join(root, 'home');
  const acHome = path.join(root, 'ac-home');
  for (const dir of [home, acHome]) mkdirSync(dir, { recursive: true });
  const repo = await createScratchGitRepo({ parentDir: root, name: 'repo-' });
  await repo.git(['branch', '-M', 'main']);

  const stubPath = path.join(root, 'stub-agent.sh');
  writeFileSync(
    stubPath,
    `#!/bin/sh
printf '${BANNER}\\n'
head -c 4096 /dev/zero | tr '\\0' '.'
printf '\\n'
exec cat
`,
  );
  chmodSync(stubPath, 0o700);

  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith('AGENT_CONSOLE')) delete childEnv[name];
  }
  for (const name of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN']) delete childEnv[name];
  const port = getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  Object.assign(childEnv, {
    NODE_ENV: 'development',
    HOME: home,
    SHELL: '/bin/sh',
    AGENT_CONSOLE_HOME: acHome,
    AGENT_CONSOLE_MCP_AUTH: 'warn',
    AUTH_MODE: 'none',
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'info',
  });

  let server: ReturnType<typeof Bun.spawn> | undefined;
  let serverLog = '';
  const startServer = async (name: string, env: Record<string, string> = {}): Promise<void> => {
    serverLog = path.join(root, `server-${name}.log`);
    server = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: { ...childEnv, ...env },
      stdout: Bun.file(serverLog),
      stderr: Bun.file(path.join(root, `server-${name}.err.log`)),
    });
    await waitFor('the server', () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false), 30_000);
  };
  const stopServer = async (): Promise<void> => {
    if (!server) return;
    server.kill('SIGTERM');
    if (!(await within(() => server!.exitCode !== null || server!.signalCode !== null, 15_000))) server.kill('SIGKILL');
    await server.exited;
    server = undefined;
  };
  const json = async (method: string, url: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new SetupError(`${method} ${url}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const query = <T>(sql: string, ...params: string[]): T | null => {
    const db = openSmokeDatabase(path.join(acHome, 'data.db'));
    try {
      return db.query<T, string[]>(sql).get(...params);
    } finally {
      db.close();
    }
  };
  const boundSession = (key: string): string => {
    const row = query<{ id: string }>("SELECT resource_id AS id FROM bootstrap_bindings WHERE kind = 'session' AND key = ?", key);
    if (!row) throw new SetupError(`no binding for "${key}"`);
    return row.id;
  };
  const linkOf = (sessionId: string): Link => {
    const row = query<Link>(
      'SELECT id, parent_session_id AS parentSessionId, parent_worker_id AS parentWorkerId FROM sessions WHERE id = ?',
      sessionId,
    );
    if (!row) throw new SetupError(`no session row ${sessionId}`);
    return row;
  };
  const agentWorkerOf = (sessionId: string): string => {
    const row = query<{ id: string }>("SELECT id FROM workers WHERE session_id = ? AND type = 'agent'", sessionId);
    if (!row) throw new SetupError(`no agent worker for ${sessionId}`);
    return row.id;
  };
  const sessionPassDone = () =>
    waitFor('the bootstrap session pass', () => readFileSync(serverLog, 'utf-8').includes('Bootstrap: sessions report'), 60_000);

  try {
    console.log('==> start 1: register the stub agent');
    await startServer('1');
    const { agent } = (await json('POST', '/api/agents', {
      name: 'Stub agent',
      commandTemplate: `${stubPath} {{prompt}}`,
      continueTemplate: `${stubPath} --continued`,
    })) as { agent: { id: string } };
    await stopServer();

    const configPath = path.join(root, 'bootstrap.yaml');
    writeFileSync(
      configPath,
      `version: 1
repositories:
  - key: app
    path: ${repo.dir}
sessions:
  - key: watch
    repository: app
    branch: ops/watch
    agent: ${agent.id}
    children:
      - key: helper
        branch: ops/helper
        agent: ${agent.id}
        prompts:
          onCreate: help
`,
    );
    const bootstrap = { AGENT_CONSOLE_BOOTSTRAP_FILE: configPath };

    console.log('==> start 2: the config is applied, then the parent is deleted');
    await startServer('2', bootstrap);
    await sessionPassDone();
    const oldParent = boundSession('watch');
    const child = boundSession('helper');
    check(linkOf(child).parentSessionId === oldParent, 'control: the child is linked to the first parent');
    await json('DELETE', `/api/sessions/${oldParent}`);
    await stopServer();

    console.log('==> start 3: the parent is created again');
    await startServer('3', bootstrap);
    await sessionPassDone();
    const newParent = boundSession('watch');
    check(newParent !== oldParent, 'control: the parent has a new session id', { oldParent, newParent });
    const link = linkOf(child);
    check(
      link.parentSessionId === newParent && link.parentWorkerId === agentWorkerOf(newParent),
      "1: the child's stored parent link is the new parent",
      { stored: link, oldParent, newParent },
    );

    const childWorker = await attachWorker(baseUrl, child, agentWorkerOf(child));
    const parentWorker = await attachWorker(baseUrl, newParent, agentWorkerOf(newParent));
    try {
      const told = await within(() => childWorker.output().includes('[Reply Instructions]'), 60_000);
      const named = childWorker.output().split('[Reply Instructions]')[1]?.match(/toSessionId: "?([0-9a-f-]{36})/)?.[1];
      check(told && childWorker.output().includes(NOTICE_TAG), '2: the child receives the message');
      check(named === newParent, '2: its reply instructions name the new parent', { named: named ?? null });

      if (named !== undefined) {
        const mcp = async (method: string, params: unknown, sessionHeader?: string) =>
          fetch(`${baseUrl}/mcp`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              ...(sessionHeader ? { 'Mcp-Session-Id': sessionHeader } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(method.startsWith('notifications/') ? {} : { id: 1 }) }),
          });
        const initialized = await mcp('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'relink-smoke', version: '1.0.0' },
        });
        const mcpSessionId = initialized.headers.get('mcp-session-id') ?? '';
        await mcp('notifications/initialized', {}, mcpSessionId);
        const res = await mcp(
          'tools/call',
          { name: 'send_session_message', arguments: { toSessionId: named, fromSessionId: child, content: REPORT_MARKER } },
          mcpSessionId,
        );
        const body = (await res.json()) as { result?: { isError?: boolean } };
        check(body.result !== undefined && !body.result.isError, '3: the report is accepted', body);
        check(
          await within(() => parentWorker.output().includes(NOTICE_TAG), 60_000),
          '3: and reaches the new parent',
        );
      } else {
        check(false, '3: a report reaches the new parent (no reply instructions were received)');
      }
    } finally {
      childWorker.close();
      parentWorker.close();
    }

    console.log(`\n${failures === 0 ? 'OK' : `${failures} FAILED`}`);
    return failures === 0 ? 0 : 1;
  } catch (err) {
    console.error(`cannot run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    console.error(`server log: ${serverLog}`);
    return 2;
  } finally {
    await stopServer();
  }
}

if (import.meta.main) {
  process.exit(await main());
}
