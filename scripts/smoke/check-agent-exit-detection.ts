#!/usr/bin/env bun
/**
 * Shipping-path E2E for an agent ending on its own (Issue #2571): a real
 * disposable server, a real PTY and login shell, driven over the server's own
 * REST, MCP and WebSocket endpoints. The agent is a stub shell script, so
 * nothing is billed and no AI CLI is needed.
 *
 * Invocation: bun scripts/smoke/check-agent-exit-detection.ts
 *
 * The stub agent is ended with SIGKILL, and the smoke checks:
 *   1. the terminal ends with the agent: no shell is left behind it;
 *   2. the server log has exactly one `agent_worker_exited` line with the
 *      session, worker, agent and exit code;
 *   3. REST and MCP report the worker as not activated, and its stored pid is
 *      NULL;
 *   4. a notification sent while the agent is gone is stored and typed nowhere;
 *   5. after the worker is activated again (the continue template), the
 *      notification reaches the agent and the stored row is gone.
 *
 * The scratch directory is left in place; its path is printed.
 *
 * Exit: 0 all passed, 1 a check failed, 2 the smoke could not run.
 */
import './_env.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSmokeDatabase } from './smoke-database.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOTICE_TAG = 'internal:message';
const BANNER = 'STUB-AGENT-READY';

class SetupError extends Error {}

let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`);
}

/** Like {@link waitFor}, but a timeout is an answer, not an error. */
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

/** The pretty-printed log entries with this `event`, each as its `key: value` fields. */
function logEntriesWithEvent(log: string, event: string): Record<string, unknown>[] {
  // eslint-disable-next-line no-control-regex
  const plain = log.replace(/\x1b\[[0-9;]*m/g, '');
  return plain
    .split(/^(?=\[)/m)
    .map((entry) =>
      Object.fromEntries(
        [...entry.matchAll(/^ {4}(\w+): (.*)$/gm)].map(([, key, value]) => {
          try {
            return [key, JSON.parse(value) as unknown];
          } catch {
            return [key, value];
          }
        }),
      ),
    )
    .filter((fields) => fields.event === event);
}

/** One agent worker's WebSocket: the output it receives and whether its terminal ended. */
async function attachWorker(baseUrl: string, sessionId: string, workerId: string) {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws/session/${sessionId}/worker/${workerId}`;
  // Bun takes request headers here; the DOM type of the constructor does not know them.
  const HeaderedWebSocket = WebSocket as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new HeaderedWebSocket(url, { headers: { Origin: baseUrl } });
  let history = '';
  let live = '';
  let exitCode: number | undefined;
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; data?: string; exitCode?: number };
    if (message.type === 'output') live += message.data ?? '';
    if (message.type === 'history') history = message.data ?? '';
    if (message.type === 'exit') exitCode = message.exitCode;
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new SetupError(`cannot open ${url}`));
  });
  socket.send(JSON.stringify({ type: 'request-history' }));
  return {
    output: () => history + live,
    exitCode: () => exitCode,
    close: () => socket.close(),
  };
}

async function main(): Promise<number> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-agent-exit-')));
  console.log(`==> scratch root (left in place): ${root}`);
  const home = path.join(root, 'home');
  const acHome = path.join(root, 'ac-home');
  const workDir = path.join(root, 'work');
  const stubState = path.join(root, 'stub');
  for (const dir of [home, acHome, workDir, stubState]) mkdirSync(dir, { recursive: true });

  // Records its pid and arguments per session, prints enough to count as ready, then echoes its input.
  const stubPath = path.join(root, 'stub-agent.sh');
  writeFileSync(
    stubPath,
    `#!/bin/sh
echo $$ > '${stubState}'/"$AGENT_CONSOLE_SESSION_ID".pid
echo "$*" >> '${stubState}'/"$AGENT_CONSOLE_SESSION_ID".args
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
    // Fixes the log format read below, whatever the invoking environment says.
    // (`production` needs a built web client.)
    NODE_ENV: 'development',
    HOME: home,
    SHELL: '/bin/sh',
    AGENT_CONSOLE_HOME: acHome,
    AGENT_CONSOLE_MCP_AUTH: 'warn',
    AUTH_MODE: 'none',
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'warn',
  });

  const serverLog = path.join(root, 'server.log');
  let server: ReturnType<typeof Bun.spawn> | undefined;
  const sessionIds: string[] = [];
  try {
    server = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: childEnv,
      stdout: Bun.file(serverLog),
      stderr: Bun.file(path.join(root, 'server.err.log')),
    });
    await waitFor('the server', () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false), 30_000);

    const json = async (method: string, url: string, body?: unknown): Promise<unknown> => {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) throw new SetupError(`${method} ${url}: ${res.status} ${await res.text()}`);
      return res.json();
    };

    const { agent } = (await json('POST', '/api/agents', {
      name: 'Stub agent',
      commandTemplate: `${stubPath} {{prompt}}`,
      continueTemplate: `${stubPath} --continued`,
    })) as { agent: { id: string } };

    const createSession = async () => {
      const { session } = (await json('POST', '/api/sessions', { type: 'quick', locationPath: workDir, agentId: agent.id })) as {
        session: { id: string; workers: { id: string; type: string }[] };
      };
      sessionIds.push(session.id);
      const workerId = session.workers.find((w) => w.type === 'agent')?.id;
      if (!workerId) throw new SetupError('the session has no agent worker');
      return { sessionId: session.id, workerId };
    };
    const stubPid = (sessionId: string): number | undefined => {
      const file = path.join(stubState, `${sessionId}.pid`);
      return existsSync(file) ? Number(readFileSync(file, 'utf-8').trim()) || undefined : undefined;
    };

    const target = await createSession();
    const sender = await createSession();
    const worker = await attachWorker(baseUrl, target.sessionId, target.workerId);
    await waitFor('the stub agent', () => stubPid(target.sessionId) !== undefined && worker.output().includes(BANNER), 30_000);

    let requestId = 0;
    const mcp = async (method: string, params: unknown, mcpSessionId?: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
        },
        // A notification carries no id; only a request does.
        body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(method.startsWith('notifications/') ? {} : { id: ++requestId }) }),
      });
    const initialized = await mcp('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agent-exit-smoke', version: '1.0.0' },
    });
    const mcpSessionId = initialized.headers.get('mcp-session-id') ?? '';
    await mcp('notifications/initialized', {}, mcpSessionId);
    const callTool = async (name: string, args: unknown): Promise<string> => {
      const res = await mcp('tools/call', { name, arguments: args }, mcpSessionId);
      const body = (await res.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
      if (!body.result || body.result.isError) throw new SetupError(`${name} failed: ${JSON.stringify(body)}`);
      return body.result.content?.[0]?.text ?? '';
    };

    const activatedByRest = async () => {
      const { session } = (await json('GET', `/api/sessions/${target.sessionId}`)) as {
        session: { workers: { id: string; activated?: boolean }[] };
      };
      return session.workers.find((w) => w.id === target.workerId)?.activated;
    };
    const activatedByMcp = async () => {
      const status = JSON.parse(await callTool('get_session_status', { sessionId: target.sessionId })) as {
        workers: { id: string; activated?: boolean }[];
      };
      return status.workers.find((w) => w.id === target.workerId)?.activated;
    };

    const database = () => openSmokeDatabase(path.join(acHome, 'data.db'));
    const storedPid = (): number | null | undefined => {
      const db = database();
      try {
        return db.query<{ pid: number | null }, [string]>('SELECT pid FROM workers WHERE id = ?').get(target.workerId)?.pid;
      } finally {
        db.close();
      }
    };
    const storedNotifications = (): number => {
      const db = database();
      try {
        return (
          db
            .query<{ n: number }, [string, string]>(
              'SELECT count(*) AS n FROM deferred_worker_notifications WHERE session_id = ? AND worker_id = ?',
            )
            .get(target.sessionId, target.workerId)?.n ?? 0
        );
      } finally {
        db.close();
      }
    };

    check((await activatedByRest()) === true && typeof storedPid() === 'number', 'control: the running worker is activated and has a stored pid', {
      pid: storedPid(),
    });

    console.log('==> the agent is ended with SIGKILL');
    const agentPid = stubPid(target.sessionId)!;
    process.kill(agentPid, 'SIGKILL');

    const ended = await within(() => worker.exitCode() !== undefined, 30_000);
    check(ended, '1: the terminal ends with the agent', { exitCode: worker.exitCode() ?? null });

    const exitLines = () => logEntriesWithEvent(readFileSync(serverLog, 'utf-8'), 'agent_worker_exited');
    await within(() => exitLines().length > 0, 10_000);
    const lines = exitLines();
    const line = lines[0];
    check(
      lines.length === 1 &&
        line?.sessionId === target.sessionId &&
        line.workerId === target.workerId &&
        line.agentId === agent.id &&
        line.exitCode === 137,
      '2: exactly one agent_worker_exited line with its fields',
      lines,
    );

    check((await activatedByRest()) === false, '3: REST reports the worker not activated');
    check((await activatedByMcp()) === false, '3: get_session_status reports the worker not activated');
    check(await within(() => storedPid() === null, 10_000), '3: the stored pid is NULL', { pid: storedPid() });

    await callTool('send_session_message', {
      toSessionId: target.sessionId,
      toWorkerId: target.workerId,
      fromSessionId: sender.sessionId,
      content: 'smoke notice',
    });
    await Bun.sleep(5000);
    check(storedNotifications() === 1, '4: the notification sent while the agent is gone is stored', {
      rows: storedNotifications(),
    });
    check(!worker.output().includes(NOTICE_TAG), '4: and it is typed nowhere');
    worker.close();

    console.log('==> the worker is activated again');
    await json('POST', `/api/sessions/${target.sessionId}/workers/${target.workerId}/restart`, {
      continueConversation: true,
    });
    const again = await attachWorker(baseUrl, target.sessionId, target.workerId);
    try {
      const delivered = await within(() => again.output().includes(NOTICE_TAG), 90_000);
      check(delivered, '5: the notification reaches the agent', delivered ? undefined : again.output().slice(-300));
      const args = readFileSync(path.join(stubState, `${target.sessionId}.args`), 'utf-8').trimEnd().split('\n');
      check(args.at(-1) === '--continued', '5: the agent was started with the continue template', args);
      check(await within(() => storedNotifications() === 0, 10_000), '5: the stored row is gone', {
        rows: storedNotifications(),
      });
    } finally {
      again.close();
    }

    console.log(`\n${failures === 0 ? 'OK' : `${failures} FAILED`}`);
    return failures === 0 ? 0 : 1;
  } catch (err) {
    console.error(`cannot run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return 2;
  } finally {
    if (server) {
      for (const id of sessionIds) {
        await fetch(`${baseUrl}/api/sessions/${id}`, { method: 'DELETE' }).catch(() => {});
      }
      server.kill('SIGTERM');
      await server.exited;
    }
  }
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    console.error(err);
    process.exit(2);
  }
}
