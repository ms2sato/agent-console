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
 * Then the server is started again with a bootstrap config, and the session
 * keeper is checked. Only the keeper's waits and its check's period are
 * shortened, by starting the server through this file's `--serve` mode; the
 * server has no setting for them.
 *   6. a hand-made session's ended agent stays down;
 *   7. a managed session's agent ended right after a person typed stays down;
 *   8. a managed session's agent is started again after each of three ends,
 *      and gets the entry's restart prompt once each time;
 *   9. the fourth end leaves it down; after it is started by hand, its next end
 *      leaves it down too;
 *  10. the server log has the four lines of the keeper with their fields;
 *  11. over MCP a declared session is reported as `managedByConfig` and a
 *      hand-made one is not, and `pause_session`, `close_session` and
 *      `remove_worktree` refuse a declared one, which stays as it was.
 *
 * Then what a person or an agent deletes is made again by the periodic check:
 *  12. a managed session's deleted agent worker is back, gets the restart prompt
 *      once, and its config timer is back with it and fires;
 *  13. a deleted config timer is back and fires;
 *  14. a paused session gets neither back until it is resumed;
 *  15. a worker deleted a fourth time in a row stays gone, with the give-up line;
 *  16. a hand-made session's deleted worker stays gone;
 *  17. the server log has the check's lines.
 *
 * Then a managed session itself is deleted:
 *  18. it is back with a new id, on its old worktree, with `prompts.onCreate`
 *      once, and its config timer fires once per period;
 *  19. its child session names the new parent, is told so, and its report
 *      reaches the new parent;
 *  20. it is back after a second deletion and stays gone after the third, with
 *      the give-up line;
 *  21. a hand-made session that is deleted stays deleted.
 *
 * What the server gives up on is told to a person:
 *  22. the agent ended four times leaves exactly one managed-session TODO and one
 *      message to the repository's Orchestrator session, also after later ends;
 *  23. a hand-made session's ended agent leaves neither;
 *  24. an entry whose repository is not registered is told by a TODO once it has
 *      been without a session for the (shortened) time.
 *
 * Last, the server is stopped, one managed session's folder is moved aside and
 * the server is started again:
 *  25. a session a person paused before the stop is stored as paused by them;
 *  26. the session without its folder is paused by the server and stays so;
 *  27. its agent runs again once the folder is moved back;
 *  28. the session a person paused stays paused;
 *  29. one `managed_session_resumed` line is logged.
 *
 * Then worktree folders are lost (moved aside; the server takes a folder as lost after two looks 60 s apart,
 * which is not shortened):
 *  30. one declared session's folder is created again from its branch without the uncommitted file, and its
 *      agent runs;
 *  31. a file watch opened before the loss is released by the repair (the server closes its socket), and the
 *      same file viewer reports changes again;
 *  32. a person is told, and the session's own agent gets one message, which reaches its terminal;
 *  33. with every declared session's folder moved aside at once, nothing is created.
 *
 * The scratch directory is left in place; its path is printed.
 *
 * Exit: 0 all passed, 1 a check failed, 2 the smoke could not run.
 */
import './_env.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { openSmokeDatabase } from './smoke-database.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOTICE_TAG = 'internal:message';
const BANNER = 'STUB-AGENT-READY';
const SERVE_FLAG = '--serve';
const RESTART_MARKER = 'smoke-restart-prompt';
const KEEPER_DELAYS_MS = [500, 1000, 2000];
const CHECK_PERIOD_MS = 1000;
/** Long enough to pause a session between the look that saw a worker gone and the second look. */
const CHECK_CONFIRM_MS = 2000;
/** The shortest interval a timer may have. */
const TIMER_SECONDS = 30;
const TIMER_ACTION = 'smoke-timer-action';
const CREATE_MARKER = 'smoke-create-prompt';
const RECREATE_WAIT_MS = 1000;
/** Longer than any re-creation of a session here takes. */
const STILL_MISSING_MS = 20_000;
/** Longer than any shortened delay of the keeper: an agent still down after this stays down. */
const STAYS_DOWN_MS = 6000;

/** Longer than the two looks 60 s apart a lost folder needs, the repair included. */
const LOST_FOLDER_MS = 150_000;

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
    type: (data: string) => socket.send(JSON.stringify({ type: 'input', data })),
    output: () => history + live,
    exitCode: () => exitCode,
    close: () => socket.close(),
  };
}

/** A file-viewer worker's WebSocket: the paths of the changes it is sent. */
async function attachFileViewer(baseUrl: string, sessionId: string, workerId: string) {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws/session/${sessionId}/worker/${workerId}`;
  const HeaderedWebSocket = WebSocket as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new HeaderedWebSocket(url, { headers: { Origin: baseUrl } });
  const paths: string[] = [];
  let ended = false;
  socket.onclose = () => {
    ended = true;
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; paths?: string[] };
    if (message.type === 'files-changed') paths.push(...(message.paths ?? []));
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new SetupError(`cannot open ${url}`));
  });
  return { paths: () => paths, ended: () => ended, close: () => socket.close() };
}

/** An MCP client session with the server now at `baseUrl`. */
async function connectMcp(baseUrl: string) {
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
  /** A tool's answer, refusals included. */
  const toolAnswer = async (name: string, args: unknown) => {
    const res = await mcp('tools/call', { name, arguments: args }, mcpSessionId);
    const body = (await res.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
    if (!body.result) throw new SetupError(`${name} failed: ${JSON.stringify(body)}`);
    return { isError: body.result.isError === true, text: body.result.content?.[0]?.text ?? '' };
  };
  /** The text of an answer that is not a refusal. */
  const callTool = async (name: string, args: unknown): Promise<string> => {
    const { isError, text } = await toolAnswer(name, args);
    if (isError) throw new SetupError(`${name} failed: ${text}`);
    return text;
  };
  return { toolAnswer, callTool };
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
exec tee -a '${stubState}'/"$AGENT_CONSOLE_SESSION_ID".input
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

    const { callTool } = await connectMcp(baseUrl);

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

    for (const id of sessionIds.splice(0)) await json('DELETE', `/api/sessions/${id}`);
    server.kill('SIGTERM');
    await server.exited;
    server = undefined;

    console.log('==> the server is started again with a bootstrap config');
    const repo = await createScratchGitRepo({ parentDir: root, name: 'repo-' });
    await repo.git(['branch', '-M', 'main']);
    const configPath = path.join(root, 'bootstrap.yaml');
    const entry = (key: string, extra = '') => `  - key: ${key}
${extra}    repository: app
    branch: ops/${key}
    agent: ${agent.id}
    prompts:
      onRestart: ${RESTART_MARKER}
`;
    writeFileSync(
      configPath,
      `version: 1\nrepositories:\n  - key: app\n    path: ${repo.dir}\n  - key: absent\n    path: ${path.join(root, 'no-such-repository')}\nsessions:\n${entry('watch')}${entry('typed', '    orchestrator: true\n')}${entry('repair')}    timers:
      - key: tick
        intervalSeconds: ${TIMER_SECONDS}
        action: ${TIMER_ACTION}
  - key: lead
    repository: app
    branch: ops/lead
    agent: ${agent.id}
    prompts:
      onCreate: ${CREATE_MARKER}
    timers:
      - key: pulse
        intervalSeconds: ${TIMER_SECONDS}
        action: ${TIMER_ACTION}
    children:
      - key: helper
        branch: ops/helper
        agent: ${agent.id}
  - key: broken
    repository: absent
    branch: ops/broken
    agent: ${agent.id}
`,
    );
    const keeperLog = path.join(root, 'server-keeper.log');
    server = Bun.spawn({
      cmd: ['bun', fileURLToPath(import.meta.url), SERVE_FLAG],
      cwd: REPO_ROOT,
      env: { ...childEnv, LOG_LEVEL: 'info', AGENT_CONSOLE_BOOTSTRAP_FILE: configPath },
      stdout: Bun.file(keeperLog),
      stderr: Bun.file(path.join(root, 'server-keeper.err.log')),
    });
    await waitFor('the server', () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false), 30_000);
    await waitFor('the bootstrap session pass', () => readFileSync(keeperLog, 'utf-8').includes('Bootstrap: sessions report'), 60_000);

    const managed = (key: string) => {
      const db = database();
      try {
        const row = db
          .query<{ sessionId: string; workerId: string }, [string]>(
            "SELECT b.resource_id AS sessionId, w.id AS workerId FROM bootstrap_bindings b JOIN workers w ON w.session_id = b.resource_id AND w.type = 'agent' WHERE b.kind = 'session' AND b.key = ?",
          )
          .get(key);
        if (!row) throw new SetupError(`no managed session "${key}"`);
        sessionIds.push(row.sessionId);
        return row;
      } finally {
        db.close();
      }
    };
    const watch = managed('watch');
    const typed = managed('typed');
    const repair = managed('repair');
    const handMade = await createSession();

    type Target = { sessionId: string; workerId: string };
    const activated = async ({ sessionId, workerId }: Target) => {
      const { session } = (await json('GET', `/api/sessions/${sessionId}`)) as {
        session: { workers: { id: string; activated?: boolean }[] };
      };
      return session.workers.find((w) => w.id === workerId)?.activated;
    };
    const notices = (sessionId: string): number => {
      const file = path.join(stubState, `${sessionId}.input`);
      return existsSync(file) ? readFileSync(file, 'utf-8').split(RESTART_MARKER).length - 1 : 0;
    };
    /** Ends the stub agent this smoke's server started, by the pid the stub recorded. */
    const endAgent = async (target: Target): Promise<number> => {
      await waitFor('the stub agent', () => stubPid(target.sessionId) !== undefined, 30_000);
      const pid = stubPid(target.sessionId)!;
      process.kill(pid, 'SIGKILL');
      await waitFor('the worker to end', async () => !(await activated(target)) || stubPid(target.sessionId) !== pid, 30_000);
      return pid;
    };
    const startedAgain = (target: Target, pid: number) =>
      within(async () => stubPid(target.sessionId) !== pid && (await activated(target)) === true, 30_000);
    const staysDown = async (target: Target, pid: number) => {
      await Bun.sleep(STAYS_DOWN_MS);
      return stubPid(target.sessionId) === pid && (await activated(target)) === false;
    };

    console.log('==> a hand-made session and a session a person typed into');
    check(await staysDown(handMade, await endAgent(handMade)), '6: the hand-made session stays down');
    const typedWorker = await attachWorker(baseUrl, typed.sessionId, typed.workerId);
    await waitFor('the stub agent', () => typedWorker.output().includes(BANNER), 30_000);
    typedWorker.type('q\r');
    await waitFor('the typed line', () => typedWorker.output().includes('q'), 10_000);
    check(await staysDown(typed, await endAgent(typed)), '7: an agent ended right after a person typed stays down');
    typedWorker.close();
    // It is the marked session of the repository: it must run to receive what the server tells.
    await json('POST', `/api/sessions/${typed.sessionId}/workers/${typed.workerId}/restart`, { continueConversation: true });
    check(await within(async () => (await activated(typed)) === true, 30_000), '7: and is started by hand');

    /** The managed-session TODOs of one entry. */
    const toldTodos = (key: string) => {
      const db = database();
      try {
        return db
          .query<{ id: string; sessionId: string | null; scope: string }, [string]>(
            'SELECT id, session_id AS sessionId, scope FROM todos WHERE id LIKE ?',
          )
          .all(`managed-session:${key}:%`);
      } finally {
        db.close();
      }
    };
    /** The server's messages about one entry in the marked session's message files. */
    const toldMessages = (key: string): number =>
      [...new Bun.Glob(`**/messages/${typed.sessionId}/**/*.md`).scanSync({ cwd: acHome, absolute: true, dot: true })].filter(
        (file) => readFileSync(file, 'utf-8').startsWith(`Sent by the server: The agent of config entry ${key} `),
      ).length;
    const typedInput = () => readFileSync(path.join(stubState, `${typed.sessionId}.input`), 'utf-8');
    // The entry that is never there may already be told as still missing.
    const toldBeside = toldTodos('%').filter((todo) => !todo.id.startsWith('managed-session:broken:'));
    check(toldBeside.length === 0 && toldMessages('watch') === 0, 'control: nothing is told before a give-up');

    console.log('==> the agent of a managed session is ended four times');
    for (let n = 1; n <= 3; n += 1) {
      const pid = await endAgent(watch);
      check(await startedAgain(watch, pid), `8: end ${n}: the agent is running again`);
      await within(() => notices(watch.sessionId) >= n, 90_000);
      await Bun.sleep(1000);
      check(notices(watch.sessionId) === n, `8: end ${n}: it got the restart prompt once more`, {
        received: notices(watch.sessionId),
      });
    }
    const fourthPid = await endAgent(watch);
    check(await staysDown(watch, fourthPid), '9: the fourth end leaves it down');
    await json('POST', `/api/sessions/${watch.sessionId}/workers/${watch.workerId}/restart`, { continueConversation: true });
    // The route answers before the new stub has recorded its pid; the next end must not use the old one.
    check(await startedAgain(watch, fourthPid), '9: the agent started by hand has a new pid');
    check(await staysDown(watch, await endAgent(watch)), '9: and so does the next end, after a start by hand');
    check(notices(watch.sessionId) === 3, '9: no further restart prompt was sent', { received: notices(watch.sessionId) });

    const watchTodos = toldTodos('watch');
    check(
      watchTodos.length === 1 &&
        watchTodos[0]!.id.startsWith('managed-session:watch:agent-down:') &&
        watchTodos[0]!.sessionId === watch.sessionId &&
        watchTodos[0]!.scope === 'global',
      '22: exactly one TODO for the agent that is left down',
      watchTodos,
    );
    const arrived = () => typedInput().split(`from=${watch.sessionId}`).length - 1;
    await within(() => arrived() >= 1, 90_000);
    check(toldMessages('watch') === 1 && arrived() === 1, "22: and one message in the repository's Orchestrator session", {
      files: toldMessages('watch'),
      notices: arrived(),
    });
    // Only the entry that is never there may have one by now, beside the one above.
    const others = toldTodos('%').filter((todo) => !todo.id.startsWith('managed-session:broken:'));
    check(
      others.length === 1 && others[0]!.sessionId !== handMade.sessionId,
      '23: a hand-made session is told of by nothing',
      others,
    );
    await within(() => toldTodos('broken').length > 0, STILL_MISSING_MS + 30_000);
    const brokenTodos = toldTodos('broken');
    check(
      brokenTodos.length === 1 &&
        brokenTodos[0]!.id.startsWith('managed-session:broken:session-still-missing:') &&
        brokenTodos[0]!.sessionId === null,
      '24: an entry without a registered repository is told as still missing',
      brokenTodos,
    );

    const keeperLines = (event: string) =>
      logEntriesWithEvent(readFileSync(keeperLog, 'utf-8'), event).map((fields) => {
        const ids = fields.key === 'watch' && fields.sessionId === watch.sessionId && fields.workerId === watch.workerId;
        const { attempt, attempts, exitCode, reason, outcome } = fields;
        return JSON.parse(JSON.stringify({ ids, attempt, attempts, exitCode, reason, outcome })) as Record<string, unknown>;
      });
    const relaunched = keeperLines('agent_worker_relaunched');
    check(
      relaunched.length === 3 && relaunched.every((line, i) => line.ids === true && line.attempt === i + 1 && line.exitCode === 137),
      '10: three agent_worker_relaunched lines',
      relaunched,
    );
    const gaveUp = keeperLines('agent_worker_relaunch_gave_up');
    check(
      gaveUp.length === 1 && gaveUp[0]!.ids === true && gaveUp[0]!.attempts === 3 && gaveUp[0]!.exitCode === 137 && gaveUp[0]!.reason === 'limit',
      '10: one agent_worker_relaunch_gave_up line',
      gaveUp,
    );
    const still = keeperLines('agent_worker_relaunch_still_given_up');
    check(still.length === 1 && still[0]!.ids === true && still[0]!.exitCode === 137, '10: one agent_worker_relaunch_still_given_up line', still);
    const noticeLines = keeperLines('agent_worker_restart_notice');
    check(
      noticeLines.filter((line) => line.ids === true && line.outcome === 'sent').length === 3,
      '10: three agent_worker_restart_notice lines with outcome sent',
      noticeLines,
    );

    console.log('==> an agent asks about, and tries to end, a declared session');
    const keeperMcp = await connectMcp(baseUrl);
    const managedByConfig = async ({ sessionId }: Target) => {
      const { text } = await keeperMcp.toolAnswer('get_session_status', { sessionId });
      return (JSON.parse(text) as { managedByConfig?: boolean }).managedByConfig;
    };
    check((await managedByConfig(watch)) === true, '11: get_session_status says managedByConfig true');
    check((await managedByConfig(handMade)) === undefined, '11: and nothing for a hand-made session');
    /** What a refused call must leave as it was. */
    const stateOf = async ({ sessionId }: Target) => {
      const { session } = (await json('GET', `/api/sessions/${sessionId}`)) as {
        session: { status: string; pausedAt?: string; locationPath: string; workers: { id: string; activated?: boolean }[] };
      };
      return {
        status: session.status,
        paused: Boolean(session.pausedAt),
        workers: session.workers.map(({ id, activated }) => ({ id, activated })),
        folder: existsSync(session.locationPath),
      };
    };
    const refused = async (name: string, args: unknown, target: Target) => {
      const before = await stateOf(target);
      const answer = await keeperMcp.toolAnswer(name, args);
      const after = await stateOf(target);
      check(
        answer.isError && answer.text.includes("declared in the server's bootstrap config"),
        `11: ${name} refuses a declared session`,
        { answer: answer.text.slice(0, 120) },
      );
      check(
        before.status === 'active' && !before.paused && before.folder && JSON.stringify(after) === JSON.stringify(before),
        `11: and the session, its workers and its folder are as before ${name}`,
        { before, after },
      );
    };
    await refused('pause_session', { sessionId: watch.sessionId, fromSessionId: typed.sessionId }, watch);
    await refused('close_session', { sessionId: watch.sessionId }, watch);
    await refused('remove_worktree', { sessionId: typed.sessionId }, typed);

    console.log('==> a deleted worker and a deleted timer of a managed session');
    const rows = <Row>(sql: string): Row[] => {
      const db = database();
      try {
        return db.query<Row, [string]>(sql).all(repair.sessionId);
      } finally {
        db.close();
      }
    };
    const agentWorkers = () => rows<{ id: string }>("SELECT id FROM workers WHERE session_id = ? AND type = 'agent'").map((w) => w.id);
    const timerRows = () => rows<{ id: string; workerId: string }>('SELECT id, worker_id AS workerId FROM timers WHERE session_id = ?');
    const typedCount = (text: string): number => {
      const file = path.join(stubState, `${repair.sessionId}.input`);
      return existsSync(file) ? readFileSync(file, 'utf-8').split(text).length - 1 : 0;
    };
    const deleteAgentWorker = async (): Promise<string> => {
      const [workerId] = agentWorkers();
      if (!workerId) throw new SetupError('no agent worker to delete');
      await json('DELETE', `/api/sessions/${repair.sessionId}/workers/${workerId}`);
      return workerId;
    };
    /** The agent worker made in place of `old`, once it runs; undefined when none appears. */
    const madeAgain = async (old: string): Promise<string | undefined> => {
      let made: string | undefined;
      await within(async () => {
        made = agentWorkers().find((id) => id !== old);
        return made !== undefined && (await activated({ sessionId: repair.sessionId, workerId: made })) === true;
      }, 30_000);
      return made;
    };
    const onlyTimerOn = (workerId: string) => {
      const timers = timerRows();
      return timers.length === 1 && timers[0]!.workerId === workerId;
    };
    const fires = async () => {
      const before = typedCount('[internal:timer]');
      return within(() => typedCount('[internal:timer]') > before, (TIMER_SECONDS + 30) * 1000);
    };

    const first = await deleteAgentWorker();
    const second = await madeAgain(first);
    check(second !== undefined, '12: the deleted agent worker is back');
    if (second === undefined) return 1;
    check(await within(() => notices(repair.sessionId) >= 1, 90_000), '12: and got the restart prompt');
    check(await within(() => onlyTimerOn(second), 10_000), '12: its config timer is back on the new worker', timerRows());
    check(await fires(), '12: and fires');
    check(notices(repair.sessionId) === 1, '12: the restart prompt arrived once', { received: notices(repair.sessionId) });

    const deletedTimer = timerRows()[0]!.id;
    await keeperMcp.callTool('delete_timer', { timerId: deletedTimer });
    check(
      await within(() => timerRows().some((timer) => timer.id !== deletedTimer), 30_000),
      '13: the deleted config timer is back',
      timerRows(),
    );
    check(await fires(), '13: and fires');

    const pausedWorker = await deleteAgentWorker();
    await json('POST', `/api/sessions/${repair.sessionId}/pause`);
    // Paused, its timers are kept and suspended: one deleted now is gone too.
    for (const timer of timerRows()) await keeperMcp.callTool('delete_timer', { timerId: timer.id });
    await Bun.sleep(STAYS_DOWN_MS);
    check(
      agentWorkers().length === 0 && timerRows().length === 0 && notices(repair.sessionId) === 1,
      '14: a paused session gets nothing',
      { workers: agentWorkers(), timers: timerRows(), received: notices(repair.sessionId) },
    );
    await json('POST', `/api/sessions/${repair.sessionId}/resume`);
    const third = await madeAgain(pausedWorker);
    check(third !== undefined && (await within(() => onlyTimerOn(third), 10_000)), '14: and both once it is resumed');
    check(await within(() => notices(repair.sessionId) >= 2, 90_000), '14: with the restart prompt', {
      received: notices(repair.sessionId),
    });

    const fourth = await madeAgain(await deleteAgentWorker());
    check(fourth !== undefined, '15: the third deletion in a row is repaired');
    await within(() => notices(repair.sessionId) >= 3, 90_000);
    await deleteAgentWorker();
    await Bun.sleep(STAYS_DOWN_MS);
    check(agentWorkers().length === 0, '15: the fourth leaves it gone', agentWorkers());
    check(notices(repair.sessionId) === 3, '15: three restart prompts in all', { received: notices(repair.sessionId) });

    await json('DELETE', `/api/sessions/${handMade.sessionId}/workers/${handMade.workerId}`);
    await Bun.sleep(STAYS_DOWN_MS);
    const { session: handMadeNow } = (await json('GET', `/api/sessions/${handMade.sessionId}`)) as {
      session: { workers: { type: string }[] };
    };
    check(!handMadeNow.workers.some((w) => w.type === 'agent'), "16: a hand-made session's deleted worker stays gone");

    const checkLines = (event: string) =>
      logEntriesWithEvent(readFileSync(keeperLog, 'utf-8'), event).filter((fields) => fields.sessionId === repair.sessionId);
    const recreated = checkLines('managed_worker_recreated');
    check(
      recreated.length === 3 && recreated.every((line, i) => line.key === 'repair' && line.attempt === i + 1),
      '17: three managed_worker_recreated lines',
      recreated.map(({ key, attempt }) => ({ key, attempt })),
    );
    const notRecreated = checkLines('managed_worker_recreate_gave_up');
    check(
      notRecreated.length === 1 && notRecreated[0]!.attempts === 3 && notRecreated[0]!.reason === 'limit',
      '17: one managed_worker_recreate_gave_up line',
      notRecreated.map(({ key, attempts, reason }) => ({ key, attempts, reason })),
    );
    const timersMade = checkLines('managed_timer_recreated');
    check(
      timersMade.length >= 3 && timersMade.every((line) => line.key === 'repair/tick'),
      '17: managed_timer_recreated lines',
      timersMade.map(({ key }) => key),
    );

    console.log('==> a managed session is deleted');
    const lead = managed('lead');
    const helper = managed('helper');
    const count = (sessionId: string, file: 'input' | 'args', text: string): number => {
      const recorded = path.join(stubState, `${sessionId}.${file}`);
      return existsSync(recorded) ? readFileSync(recorded, 'utf-8').split(text).length - 1 : 0;
    };
    const boundSession = (key: string): string | undefined => {
      const db = database();
      try {
        return db
          .query<{ id: string }, [string]>(
            "SELECT s.id AS id FROM bootstrap_bindings b JOIN sessions s ON s.id = b.resource_id WHERE b.kind = 'session' AND b.key = ?",
          )
          .get(key)?.id;
      } finally {
        db.close();
      }
    };
    /** Deletes the entry's session and answers the one made in its place, once its agent runs. */
    const deleteAndAwait = async (sessionId: string): Promise<Target | undefined> => {
      await json('DELETE', `/api/sessions/${sessionId}`);
      const back = await within(async () => {
        const id = boundSession('lead');
        return id !== undefined && id !== sessionId && stubPid(id) !== undefined;
      }, 60_000);
      return back ? managed('lead') : undefined;
    };
    const folderOf = async (sessionId: string): Promise<string> => {
      const { session } = (await json('GET', `/api/sessions/${sessionId}`)) as { session: { locationPath: string } };
      return session.locationPath;
    };
    const parentOf = async (sessionId: string): Promise<string | undefined> => {
      const { session } = (await json('GET', `/api/sessions/${sessionId}`)) as { session: { parentSessionId?: string } };
      return session.parentSessionId;
    };
    check((await parentOf(helper.sessionId)) === lead.sessionId, 'control: the child names the first parent');
    const toldBefore = count(helper.sessionId, 'input', NOTICE_TAG);

    const folderBefore = await folderOf(lead.sessionId);
    const next = await deleteAndAwait(lead.sessionId);
    check(next !== undefined && next.sessionId !== lead.sessionId, '18: the deleted session is back with a new id');
    if (next === undefined) return 1;
    const folderAfter = await folderOf(next.sessionId);
    check(folderAfter === folderBefore && existsSync(folderAfter), '18: on its old worktree', { folderBefore, folderAfter });
    const fired = () => count(next.sessionId, 'input', '[internal:timer]');
    check(count(next.sessionId, 'args', CREATE_MARKER) === 1, '18: it got prompts.onCreate once', {
      received: count(next.sessionId, 'args', CREATE_MARKER),
    });
    for (let period = 1; period <= 2; period += 1) {
      await within(() => fired() >= period, (TIMER_SECONDS + 30) * 1000);
      await Bun.sleep(5000);
      check(fired() === period, `18: its config timer fired once in period ${period}`, { fired: fired() });
    }

    check(await within(async () => (await parentOf(helper.sessionId)) === next.sessionId, 10_000), '19: the child names the new parent');
    check(await within(() => count(helper.sessionId, 'input', NOTICE_TAG) > toldBefore, 90_000), '19: and is told so');
    const reportsBefore = count(next.sessionId, 'input', NOTICE_TAG);
    await (await connectMcp(baseUrl)).callTool('send_session_message', {
      toSessionId: next.sessionId,
      toWorkerId: next.workerId,
      fromSessionId: helper.sessionId,
      content: 'smoke report',
    });
    check(
      await within(() => count(next.sessionId, 'input', NOTICE_TAG) > reportsBefore, 90_000),
      "19: the child's report reaches the new parent",
    );

    const second2 = await deleteAndAwait(next.sessionId);
    check(second2 !== undefined, '20: back after a second deletion');
    if (second2 === undefined) return 1;
    await json('DELETE', `/api/sessions/${second2.sessionId}`);
    await Bun.sleep(STAYS_DOWN_MS);
    check(boundSession('lead') === undefined, '20: the third deletion leaves it gone');
    const sessionLines = (event: string) =>
      logEntriesWithEvent(readFileSync(keeperLog, 'utf-8'), event).filter((fields) => fields.key === 'lead');
    const madeSessions = sessionLines('managed_session_recreated');
    check(
      madeSessions.length === 2 && madeSessions.every((line) => line.decision === 'recreate'),
      '20: two managed_session_recreated lines',
      madeSessions,
    );
    const sessionGaveUp = sessionLines('managed_session_recreate_gave_up');
    check(
      sessionGaveUp.length === 1 && sessionGaveUp[0]!.previousSessionId === second2.sessionId && sessionGaveUp[0]!.count === 2,
      '20: one managed_session_recreate_gave_up line',
      sessionGaveUp,
    );

    // There is no route that lists sessions: read their ids from the database.
    const stored = (): string[] => {
      const db = database();
      try {
        return db.query<{ id: string }, []>('SELECT id FROM sessions ORDER BY id').all().map((row) => row.id);
      } finally {
        db.close();
      }
    };
    const all = stored();
    check(all.includes(handMade.sessionId), 'control: the hand-made session is there');
    const before = all.filter((id) => id !== handMade.sessionId);
    await json('DELETE', `/api/sessions/${handMade.sessionId}`);
    await Bun.sleep(STAYS_DOWN_MS);
    const after = stored();
    check(JSON.stringify(after) === JSON.stringify(before), '21: a deleted hand-made session stays deleted', { before, after });

    console.log('==> a server start finds a managed session with its folder away');
    /** The stored row, whichever columns this server's schema has. */
    const rowOf = ({ sessionId }: Target) => {
      const db = database();
      try {
        return db
          .query<{ location_path: string; paused_at: string | null; paused_origin?: string | null }, [string]>(
            'SELECT * FROM sessions WHERE id = ?',
          )
          .get(sessionId)!;
      } finally {
        db.close();
      }
    };
    const pausedAs = (target: Target, origin: string) => {
      const row = rowOf(target);
      return row.paused_at !== null && row.paused_origin === origin;
    };
    await json('POST', `/api/sessions/${typed.sessionId}/pause`);
    check(pausedAs(typed, 'user'), "25: a person's pause is stored as theirs", rowOf(typed));
    const folder = rowOf(watch).location_path;
    server.kill('SIGTERM');
    await server.exited;
    server = undefined;
    // Moved aside, not removed: it comes back below.
    renameSync(folder, `${folder}.away`);
    const resumeLog = path.join(root, 'server-resume.log');
    server = Bun.spawn({
      cmd: ['bun', fileURLToPath(import.meta.url), SERVE_FLAG],
      cwd: REPO_ROOT,
      env: { ...childEnv, LOG_LEVEL: 'info', AGENT_CONSOLE_BOOTSTRAP_FILE: configPath },
      stdout: Bun.file(resumeLog),
      stderr: Bun.file(path.join(root, 'server-resume.err.log')),
    });
    await waitFor('the server', () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false), 30_000);
    await waitFor('the bootstrap session pass', () => readFileSync(resumeLog, 'utf-8').includes('Bootstrap: sessions report'), 60_000);
    await Bun.sleep(STAYS_DOWN_MS);
    check(pausedAs(watch, 'server'), "26: it is paused, by the server, and stays so while its folder is away", rowOf(watch));

    renameSync(`${folder}.away`, folder);
    const resumed = await within(
      async () => rowOf(watch).paused_at === null && (await activated(watch)) === true,
      30_000,
    );
    check(resumed, '27: its agent runs again once the folder is back', rowOf(watch));
    await Bun.sleep(STAYS_DOWN_MS);
    check(pausedAs(typed, 'user'), '28: the session a person paused stays paused', rowOf(typed));
    const resumedLines = logEntriesWithEvent(readFileSync(resumeLog, 'utf-8'), 'managed_session_resumed');
    check(
      resumedLines.length === 1 && resumedLines[0]!.sessionId === watch.sessionId && resumedLines[0]!.key === 'watch',
      '29: one managed_session_resumed line',
      resumedLines.map(({ key, attempt }) => ({ key, attempt })),
    );

    console.log('==> the folder of one declared session is lost');
    /** A file-viewer worker's socket: the changed paths it has been sent. */
    const watchFiles = async (sessionId: string, workerId: string) => {
      const socket = await attachFileViewer(baseUrl, sessionId, workerId);
      return {
        ...socket,
        reports: async (name: string) => {
          writeFileSync(path.join(folder, name), 'x');
          return within(() => socket.paths().includes(name), 30_000);
        },
      };
    };
    const { worker: viewer } = (await json('POST', `/api/sessions/${watch.sessionId}/workers`, { type: 'file-viewer' })) as {
      worker: { id: string };
    };
    const watchedBefore = await watchFiles(watch.sessionId, viewer.id);
    check(await watchedBefore.reports('before-loss.txt'), 'control: the file watch reports a change before the loss');
    const agentBefore = stubPid(watch.sessionId)!;
    const watchInput = path.join(stubState, `${watch.sessionId}.input`);
    const typedIntoWatch = () => (existsSync(watchInput) ? readFileSync(watchInput, 'utf-8') : '');
    const inputBefore = typedIntoWatch().length;
    const lost = `${folder}.lost`;
    renameSync(folder, lost);
    const recreatedLines = () =>
      logEntriesWithEvent(readFileSync(resumeLog, 'utf-8'), 'managed_session_folder_recreated');
    const repaired = await within(
      async () => existsSync(folder) && stubPid(watch.sessionId) !== agentBefore && (await activated(watch)) === true,
      LOST_FOLDER_MS,
    );
    check(repaired, '30: the lost folder is created again and the agent runs', rowOf(watch));
    check(
      !existsSync(path.join(folder, 'before-loss.txt')) && existsSync(path.join(lost, 'before-loss.txt')),
      '30: from its branch, without what was not committed',
    );
    // The log is written behind the server's own work.
    await within(() => recreatedLines().length >= 1, 30_000);
    check(
      recreatedLines().length === 1 && recreatedLines()[0]!.sessionId === watch.sessionId && recreatedLines()[0]!.key === 'watch',
      '30: one managed_session_folder_recreated line',
      recreatedLines().map(({ key }) => ({ key })),
    );
    // Not closed here: watches are shared by path, so a subscription the repair left behind would hand the
    // next one the watcher of the removed folder.
    check(
      await within(() => watchedBefore.ended(), 30_000),
      '31: the repair releases the file watch opened before the loss',
    );
    const watchedAfter = await watchFiles(watch.sessionId, viewer.id);
    check(await watchedAfter.reports('after-repair.txt'), '31: and the same file viewer reports changes again');
    watchedAfter.close();
    const folderTodos = toldTodos('watch').filter((todo) => todo.id.startsWith('managed-session:watch:folder-recreated:'));
    check(folderTodos.length === 1, '32: one TODO says the folder was created again', folderTodos);
    const ownMessages = () =>
      [...new Bun.Glob(`**/messages/${watch.sessionId}/**/*.md`).scanSync({ cwd: acHome, absolute: true, dot: true })].filter(
        (file) => readFileSync(file, 'utf-8').startsWith('Sent by the server: The folder of config entry watch '),
      );
    await within(() => ownMessages().length >= 1, 30_000);
    const [message] = ownMessages();
    check(ownMessages().length === 1, "32: the session's own agent got one message about it", { files: ownMessages().length });
    check(
      message !== undefined && (await within(() => typedIntoWatch().slice(inputBefore).includes(message), 90_000)),
      '32: and the notification naming its file is typed into the agent',
      { message, newInput: typedIntoWatch().slice(inputBefore).slice(-600) },
    );

    console.log('==> the folders of all declared sessions are lost at once');
    const declared = (() => {
      const db = database();
      try {
        return db
          .query<{ id: string; location_path: string }, []>(
            "SELECT s.id AS id, s.location_path AS location_path FROM bootstrap_bindings b JOIN sessions s ON s.id = b.resource_id WHERE b.kind = 'session'",
          )
          .all();
      } finally {
        db.close();
      }
    })();
    check(declared.length >= 2, 'control: two or more declared sessions exist', { count: declared.length });
    const folders = [...new Set(declared.map((row) => row.location_path))];
    for (const each of folders) renameSync(each, `${each}.all-away`);
    await Bun.sleep(LOST_FOLDER_MS / 2);
    check(
      folders.every((each) => !existsSync(each)) && recreatedLines().length === 1,
      '33: with every folder away at once, nothing is created',
      { back: folders.filter((each) => existsSync(each)).length },
    );
    const allAway = logEntriesWithEvent(readFileSync(resumeLog, 'utf-8'), 'managed_session_folders_all_away');
    check(allAway.length === 1, '33: and one warn line says so', { lines: allAway.length });
    for (const each of folders) renameSync(`${each}.all-away`, each);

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

/** The server itself, with the keeper's waits and its check's period shortened. Runs in the child this smoke spawns. */
async function serve(): Promise<void> {
  const { KEEPER_TIMING_DEFAULTS } = await import('../../packages/server/src/services/bootstrap/managed-session-keeper.js');
  KEEPER_TIMING_DEFAULTS.delaysMs = KEEPER_DELAYS_MS;
  const { CHECK_TIMING_DEFAULTS } = await import('../../packages/server/src/services/bootstrap/managed-session-check.js');
  CHECK_TIMING_DEFAULTS.periodMs = CHECK_PERIOD_MS;
  CHECK_TIMING_DEFAULTS.confirmMs = CHECK_CONFIRM_MS;
  const { RECREATION_TIMING_DEFAULTS } = await import('../../packages/server/src/services/bootstrap/managed-session-recreation.js');
  RECREATION_TIMING_DEFAULTS.waitMs = RECREATE_WAIT_MS;
  RECREATION_TIMING_DEFAULTS.stillMissingMs = STILL_MISSING_MS;
  await import('../../packages/server/src/index.js');
}

if (import.meta.main && process.argv.includes(SERVE_FLAG)) {
  await serve();
} else if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    console.error(err);
    process.exit(2);
  }
}
