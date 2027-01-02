#!/usr/bin/env bun
/**
 * Shipping-path E2E for Claude Code's start-up trust question (Issue #2561):
 * the REAL `claude` CLI, in a real PTY spawned by a real disposable server,
 * driven over the server's own WebSocket, MCP and REST endpoints.
 *
 * Invocation: NODE_ENV=development bun scripts/smoke/check-startup-question.ts
 *
 * Needs `claude` on PATH. Nothing is billed: the model is a stub on loopback
 * (`stub-anthropic-api.ts`) and the CLI is given a made-up API key, so it is
 * "logged in" only against the stub. The config directory is a fresh minimal
 * one that trusts nothing but the sender's folder, checked to carry no
 * credential. Host-wide managed settings still apply to the CLI.
 *
 * For an untrusted plain folder and an untrusted git worktree it checks:
 *   1. the session shows `asking` within 3 s of the question being drawn;
 *   2. a notice sent then is not typed for 15 s and the question stays;
 *   3. there is no TODO shortly before a minute and exactly one after it;
 *   4. after "yes" the session is `idle`; when the notice is typed and whether
 *      the CLI took it (it reaches the stub) is recorded;
 *   5. after "no" (Enter, and Esc) the terminal ends with the CLI, the worker
 *      is not activated, the notice is typed nowhere, and the notice reaches
 *      the CLI after the next activation (a fresh conversation) is answered
 *      "yes". What continuing the never-started conversation does is recorded
 *      for one run; it is not a pass condition.
 *
 * In the "folder, yes" run it also checks the agent-waiting log, its period
 * shortened to 20 s by a preload (`fixtures/short-agent-waiting-period.ts`):
 *   6. one `agent_worker_waiting` line after one period at the question and a
 *      second after two, with `startupQuestion: true`;
 *   7. after the answer one `agent_worker_waiting_ended` line, and no further
 *      `agent_worker_waiting` line for more than a period.
 *
 * The scratch directory is left in place; its path is printed.
 *
 * Exit: 0 all passed, 1 a check failed, 2 the smoke could not run.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS, seedIsolatedClaudeConfig } from './isolated-claude-config.js';
import { startStubAnthropicApi } from './stub-anthropic-api.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const STUB_API_KEY = 'sk-ant-stub-not-a-key';
const DOWN = '\x1b[B';
const ESC = '\x1b';
const ENTER = '\r';
const NOTICE_TAG = 'internal:message';
/** Keep equal to the preload's period; it is not imported so that this file does not patch anything. */
const WAITING_PERIOD_MS = 20_000;

class SetupError extends Error {}

let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`);
}
const observe = (what: string, value: unknown) => console.log(`  OBSERVED: ${what} -- ${JSON.stringify(value)}`);

/** Screen text without escape sequences and whitespace (the TUI positions words with cursor moves). */
function squash(output: string): string {
  // eslint-disable-next-line no-control-regex
  return output.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, '').replace(/\s+/g, '');
}

async function waitFor<T>(what: string, read: () => T | Promise<T>, timeoutMs: number): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new SetupError(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await Bun.sleep(100);
  }
}

/** Like {@link waitFor}, but a timeout is an answer, not an error. */
async function within(read: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!read()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(100);
  }
  return true;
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

/** One agent worker's WebSocket: its output, its activity changes, and input to it. */
async function attachWorker(baseUrl: string, sessionId: string, workerId: string) {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws/session/${sessionId}/worker/${workerId}`;
  // Bun takes request headers here; the DOM type of the constructor does not know them.
  const HeaderedWebSocket = WebSocket as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new HeaderedWebSocket(url, { headers: { Origin: baseUrl } });
  let history = '';
  let live = '';
  const states: Array<{ at: number; state: string }> = [];
  let dialogAt: number | undefined;
  let exitCode: number | undefined;
  const output = () => history + live;
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { type: string; data?: string; state?: string; exitCode?: number };
    if (message.type === 'output') live += message.data ?? '';
    if (message.type === 'history') history = message.data ?? '';
    if (message.type === 'exit') exitCode = message.exitCode;
    if (message.type === 'activity' && message.state) states.push({ at: Date.now(), state: message.state });
    if (dialogAt === undefined && squash(output()).includes('Yes,Itrustthis')) dialogAt = Date.now();
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new SetupError(`cannot open ${url}`));
  });
  socket.send(JSON.stringify({ type: 'request-history' }));
  return {
    output,
    states,
    state: () => states.at(-1)?.state ?? 'idle',
    dialogAt: () => dialogAt,
    exitCode: () => exitCode,
    write: (data: string) => socket.send(JSON.stringify({ type: 'input', data })),
    close: () => socket.close(),
  };
}

async function main(): Promise<number> {
  if (!process.env.NODE_ENV) {
    console.error('NODE_ENV must be set explicitly (production|development|test): this smoke boots the real server.');
    return 2;
  }
  const claude = Bun.which('claude');
  if (!claude) {
    console.error('cannot run: no `claude` on PATH');
    return 2;
  }

  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-startup-question-')));
  console.log(`==> scratch root (left in place): ${root}`);
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const acHome = path.join(root, 'ac-home');
  const configDir = path.join(root, 'claude-config');
  const folders = path.join(root, 'folders');
  const senderDir = path.join(folders, 'sender');
  for (const dir of [home, binDir, acHome, senderDir]) mkdirSync(dir, { recursive: true });
  symlinkSync(realpathSync(claude), path.join(binDir, 'claude'));
  writeFileSync(
    path.join(home, '.profile'),
    `export PATH='${binDir}':"$PATH"\nexport CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexport DISABLE_AUTOUPDATER=1\n`,
  );

  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith('CLAUDE') || name.startsWith('AGENT_CONSOLE')) delete childEnv[name];
  }
  for (const name of [...CLAUDE_AUTH_ENV_VARS, 'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN']) delete childEnv[name];
  const port = getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  Object.assign(childEnv, {
    HOME: home,
    PATH: `${binDir}:${childEnv.PATH}`,
    AGENT_CONSOLE_HOME: acHome,
    AGENT_CONSOLE_MCP_AUTH: 'warn',
    AUTH_MODE: 'none',
    HOST: '127.0.0.1',
    PORT: String(port),
    // The agent-waiting log's ended line is an info line.
    LOG_LEVEL: 'info',
    CLAUDE_CONFIG_DIR: configDir,
    GIT_SSH_COMMAND: 'false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  });

  seedIsolatedClaudeConfig(configDir, [senderDir], { base: 'minimal' });
  assertNoClaudeAuth(configDir, childEnv);
  // Written after the assertion, which takes any field with "ApiKey" in its name for a credential.
  const configFile = path.join(configDir, '.claude.json');
  const config = JSON.parse(readFileSync(configFile, 'utf-8')) as Record<string, unknown>;
  config.customApiKeyResponses = { approved: [STUB_API_KEY.slice(-20)], rejected: [] };
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });

  const stub = startStubAnthropicApi();
  childEnv.ANTHROPIC_BASE_URL = stub.baseUrl;
  childEnv.ANTHROPIC_API_KEY = STUB_API_KEY;

  let server: ReturnType<typeof Bun.spawn> | undefined;
  const sessionIds: string[] = [];
  try {
    const plain = (name: string) => {
      const dir = path.join(folders, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    // Trust is recorded per main repository, so every worktree gets its own.
    const worktree = async (name: string) => {
      const repo = await createScratchGitRepo({ parentDir: plain(`${name}-repo`), name: 'main-' });
      const tree = path.join(folders, name);
      const added = Bun.spawnSync(['git', '-C', repo.dir, 'worktree', 'add', tree, '-b', 'smoke'], { env: repo.env });
      if (added.exitCode !== 0) throw new SetupError(`git worktree add: ${added.stderr.toString()}`);
      return tree;
    };
    const runs = [
      { name: 'folder, yes', dir: plain('folder-yes'), answer: 'yes' as const },
      { name: 'worktree, yes', dir: await worktree('tree-yes'), answer: 'yes' as const },
      { name: 'folder, no by Enter', dir: plain('folder-no'), answer: ENTER },
      { name: 'worktree, no by Enter', dir: await worktree('tree-no'), answer: ENTER },
      { name: 'folder, no by Esc', dir: plain('folder-esc'), answer: ESC, observeContinue: true },
    ];

    const version = Bun.spawnSync([realpathSync(claude), '--version']).stdout.toString().trim();
    observe('CLI (API key accepted by the stub, no account login)', version);

    server = Bun.spawn({
      cmd: ['bun', '--preload', './scripts/smoke/fixtures/short-agent-waiting-period.ts', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: childEnv,
      stdout: Bun.file(path.join(root, 'server.log')),
      stderr: Bun.file(path.join(root, 'server.err.log')),
    });
    await waitFor(
      'the server',
      () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false),
      30_000,
    );

    const createSession = async (locationPath: string) => {
      const res = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'quick', locationPath, agentId: 'claude-code-builtin' }),
      });
      if (!res.ok) throw new SetupError(`session creation failed: ${res.status} ${await res.text()}`);
      const { session } = (await res.json()) as { session: { id: string; workers: { id: string; type: string }[] } };
      sessionIds.push(session.id);
      const workerId = session.workers.find((w) => w.type === 'agent')?.id;
      if (!workerId) throw new SetupError('the session has no agent worker');
      return { sessionId: session.id, workerId };
    };

    // Each call has its own request id, as the protocol asks of a client.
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
      clientInfo: { name: 'startup-question-smoke', version: '1.0.0' },
    });
    const mcpSessionId = initialized.headers.get('mcp-session-id') ?? '';
    await mcp('notifications/initialized', {}, mcpSessionId);

    const sender = await createSession(senderDir);
    /** Returns the message file's name: the notice carries the file's path, not the content. */
    const sendNotice = async (to: { sessionId: string; workerId: string }, content = 'smoke notice') => {
      const res = await mcp(
        'tools/call',
        {
          name: 'send_session_message',
          arguments: { toSessionId: to.sessionId, toWorkerId: to.workerId, fromSessionId: sender.sessionId, content },
        },
        mcpSessionId,
      );
      const body = (await res.json()) as { result?: { isError?: boolean; content?: { text: string }[] } };
      const text = body.result?.content?.[0]?.text;
      if (!text || body.result?.isError) throw new SetupError(`send_session_message failed: ${JSON.stringify(body)}`);
      return (JSON.parse(text) as { messageId: string }).messageId;
    };

    const todosFor = async (target: { sessionId: string; workerId: string }) => {
      const res = await fetch(`${baseUrl}/api/todos`);
      if (!res.ok) throw new SetupError(`GET /api/todos: ${res.status}`);
      const { todos } = (await res.json()) as { todos: { id: string; title: string; body: string }[] };
      return todos.filter((t) => t.id.startsWith(`startup-question:${target.sessionId}:${target.workerId}:`));
    };

    const isActivated = async (target: { sessionId: string; workerId: string }) => {
      const res = await fetch(`${baseUrl}/api/sessions/${target.sessionId}`);
      if (!res.ok) throw new SetupError(`GET /api/sessions/:id: ${res.status}`);
      const { session } = (await res.json()) as { session: { workers: { id: string; activated?: boolean }[] } };
      return session.workers.find((w) => w.id === target.workerId)?.activated;
    };

    const waitingLines = (target: { workerId: string }, event: string) =>
      logEntriesWithEvent(readFileSync(path.join(root, 'server.log'), 'utf-8'), event).filter(
        (line) => line.workerId === target.workerId,
      );

    await Promise.all(
      runs.map(async (run) => {
        const label = (what: string) => `[${run.name}] ${what}`;
        const target = await createSession(run.dir);
        const worker = await attachWorker(baseUrl, target.sessionId, target.workerId);
        try {
          const drawnAt = await waitFor(label('the question'), () => worker.dialogAt(), 60_000);
          await within(() => worker.state() === 'asking', 10_000);
          const askingAt = worker.states.find((s) => s.state === 'asking')?.at;
          check(askingAt !== undefined && askingAt - drawnAt < 3000, label('1: asking within 3 s of the question'), {
            ms: askingAt === undefined ? null : askingAt - drawnAt,
          });
          if (askingAt === undefined) return;

          await sendNotice(target);
          await Bun.sleep(15_000);
          check(
            !worker.output().includes(NOTICE_TAG) && worker.state() === 'asking' && !squash(worker.output()).includes("didn'tstart"),
            label('2: the notice is not typed for 15 s and the CLI still asks'),
          );

          const checksLog = run.name === 'folder, yes';
          const checkWaiting = async (periods: number) => {
            // Half a period after the last line that must be there.
            await Bun.sleep(Math.max(0, askingAt + (periods + 0.5) * WAITING_PERIOD_MS - Date.now()));
            const lines = waitingLines(target, 'agent_worker_waiting');
            check(
              lines.length === periods && lines.every((line) => line.startupQuestion === true),
              label(`6: ${periods} waiting line(s) with startupQuestion true after ${periods} period(s)`),
              lines,
            );
          };
          if (checksLog) {
            await checkWaiting(1);
            await checkWaiting(2);
          }

          await Bun.sleep(Math.max(0, askingAt + 50_000 - Date.now()));
          check((await todosFor(target)).length === 0, label('3: no TODO 50 s after asking'));
          await Bun.sleep(Math.max(0, askingAt + 65_000 - Date.now()));
          const todos = await todosFor(target);
          check(todos.length === 1, label('3: exactly one TODO after a minute'), todos.map((t) => t.title));
          if (todos[0]) observe(label('TODO body'), todos[0].body);

          const mark = worker.output().length;
          if (run.answer === 'yes') {
            worker.write(DOWN);
            await Bun.sleep(500);
          }
          const answeredAt = Date.now();
          worker.write(run.answer === 'yes' ? ENTER : run.answer);
          const activity = () =>
            worker.states.filter((s) => s.at >= answeredAt).map((s) => ({ ms: s.at - answeredAt, state: s.state }));
          // The CLI submitted the notice if it reaches the model, here the stub.
          const noticeAtStub = (from = 0, messageId = '') =>
            stub.requests
              .slice(from)
              .some((r) => r.body.includes(NOTICE_TAG) && r.body.includes(target.sessionId) && r.body.includes(messageId));
          if (run.answer === 'yes') {
            check(await within(() => worker.state() === 'idle', 5000), label('idle after the answer'), worker.state());
            const typed = await within(() => worker.output().slice(mark).includes(NOTICE_TAG), 60_000);
            observe(label('4: notice typed, ms after the answer'), typed ? Date.now() - answeredAt : 'not within 60 s');
            observe(label('4: the CLI took the notice (it reached the stub)'), await within(noticeAtStub, 20_000));
            observe(label('activity after the answer'), activity());
            check(worker.state() !== 'asking', label('does not stay asking'), worker.state());
            check((await todosFor(target)).length === 1, label('the TODO stays open until it is closed by hand'));
            if (!checksLog) return;
            const ended = () => waitingLines(target, 'agent_worker_waiting_ended');
            await within(() => ended().length > 0, 5000);
            check(
              ended().length === 1 && ended()[0]?.ended === 'state-changed',
              label('7: one ended line after the answer'),
              ended(),
            );
            const linesAtEnd = waitingLines(target, 'agent_worker_waiting').length;
            await Bun.sleep(WAITING_PERIOD_MS + 5000);
            check(
              linesAtEnd > 0 && waitingLines(target, 'agent_worker_waiting').length === linesAtEnd,
              label('7: no further waiting line for more than a period after the answer'),
              { linesAtEnd, after: waitingLines(target, 'agent_worker_waiting').length, state: worker.state() },
            );
            return;
          }

          const ended = await within(() => worker.exitCode() !== undefined, 30_000);
          check(ended, label('5: the terminal ends after "no"'), squash(worker.output().slice(mark)).slice(-400));
          observe(label('5: exit code'), worker.exitCode() ?? null);
          check((await isActivated(target)) === false, label('5: the worker is not activated'));
          await Bun.sleep(3000);
          check(!worker.output().includes(NOTICE_TAG) && !noticeAtStub(), label('5: the notice is typed nowhere'));
          observe(label('activity after the answer'), activity());
          check((await todosFor(target)).length === 1, label('the TODO stays open until it is closed by hand'));

          // The next activation, answered "yes" in the terminal.
          const activate = async (continueConversation: boolean) => {
            const restarted = await fetch(
              `${baseUrl}/api/sessions/${target.sessionId}/workers/${target.workerId}/restart`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ continueConversation }),
              },
            );
            check(restarted.status === 200, label('5: the worker is activated again'), restarted.status);
            return attachWorker(baseUrl, target.sessionId, target.workerId);
          };
          /** Answers the question if it is shown; false when it is not. */
          const answerYes = async (again: Awaited<ReturnType<typeof attachWorker>>, timeoutMs: number) => {
            if (!(await within(() => again.dialogAt() !== undefined, timeoutMs))) return false;
            await within(() => again.state() === 'asking', 10_000);
            again.write(DOWN);
            await Bun.sleep(500);
            again.write(ENTER);
            return true;
          };

          let trustAnswered = false;
          if (run.observeContinue) {
            // The CLI never started a conversation, so there is none to continue.
            const continued = await activate(true);
            try {
              trustAnswered = await answerYes(continued, 30_000);
              await within(() => continued.exitCode() !== undefined, 30_000);
              observe(label('5: continuing after "no"'), {
                questionShown: trustAnswered,
                exitCode: continued.exitCode() ?? null,
                noConversation: squash(continued.output()).includes('Noconversationfound'),
                noticeAtStub: noticeAtStub(),
              });
            } finally {
              continued.close();
            }
          }

          // The continue attempt's terminal may have taken the first notice, which removes it from the
          // queue: queue another for the next activation to deliver.
          let secondNotice: string | undefined;
          if (run.observeContinue) {
            check((await isActivated(target)) === false, label('5: the worker is not activated after continuing'));
            secondNotice = await sendNotice(target, 'second smoke notice');
          }

          // Only requests made from here on count, not the continue attempt's.
          const requestsBefore = stub.requests.length;
          const again = await activate(false);
          try {
            // Trust is already recorded when the continue attempt answered the question.
            if (!trustAnswered) {
              check(await answerYes(again, 60_000), label('5: the question is shown again'), squash(again.output()).slice(-400));
            }
            check(
              await within(() => noticeAtStub(requestsBefore, secondNotice), 90_000),
              label('5: the notice reaches the CLI after the next activation'),
              { screen: squash(again.output()).slice(-400), exitCode: again.exitCode() ?? null },
            );
          } finally {
            again.close();
          }
        } finally {
          worker.close();
        }
      }),
    );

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
    await stub.stop();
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
