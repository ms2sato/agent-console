#!/usr/bin/env bun
/**
 * Shipping-path smoke for `restart_agent`: a parent restarts a child whose agent
 * process is alive, ignores its input and ignores HUP, INT and TERM. A real
 * disposable server, real PTYs, and the server's own MCP and REST endpoints; the
 * child is made by `delegate_to_worktree`, so the parent link is the real one.
 *
 * Invocation: bun scripts/smoke/check-mcp-restart-agent.ts
 *
 * Nothing is billed: both agents are a shell stub. Linux or macOS.
 *
 * Checks: the old process is gone and a new one runs, started by the continue
 * template; the caller's own process is untouched; a caller naming itself is
 * refused.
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

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Every wait is bounded generously, for a loaded host. */
const WAIT_MS = 60_000;
/** A request's deadline, through the reading of its body. */
const deadline = () => AbortSignal.timeout(WAIT_MS);

class SetupError extends Error {}

let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`);
}

async function within(read: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await read())) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

async function waitFor(what: string, read: () => boolean | Promise<boolean>): Promise<void> {
  if (!(await within(read))) throw new SetupError(`timed out waiting for ${what}`);
}

function getFreePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') });
  const { port } = server;
  server.stop(true);
  if (port === undefined) throw new SetupError('no free port');
  return port;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An MCP client session with the server at `baseUrl`. */
async function connectMcp(baseUrl: string) {
  let requestId = 0;
  const mcp = async (method: string, params: unknown, mcpSessionId?: string) =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      signal: deadline(),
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
    clientInfo: { name: 'restart-agent-smoke', version: '1.0.0' },
  });
  const mcpSessionId = initialized.headers.get('mcp-session-id') ?? '';
  await mcp('notifications/initialized', {}, mcpSessionId);
  return async (name: string, args: unknown) => {
    let body: { result?: { isError?: boolean; content?: { text?: string }[] } };
    try {
      const res = await mcp('tools/call', { name, arguments: args }, mcpSessionId);
      body = (await res.json()) as typeof body;
    } catch (err) {
      if (!(err instanceof Error && err.name === 'TimeoutError')) throw err;
      return { isError: true, text: `${name} did not answer within ${WAIT_MS} ms` };
    }
    if (!body.result) throw new SetupError(`${name} failed: ${JSON.stringify(body)}`);
    return { isError: body.result.isError === true, text: body.result.content?.[0]?.text ?? '' };
  };
}

async function main(): Promise<number> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-restart-agent-')));
  console.log(`==> scratch root (left in place): ${root}`);
  const home = path.join(root, 'home');
  const acHome = path.join(root, 'ac-home');
  const workDir = path.join(root, 'work');
  const stubState = path.join(root, 'stub');
  for (const dir of [home, acHome, workDir, stubState]) mkdirSync(dir, { recursive: true });

  // Appends its pid and arguments per session, then becomes a process that reads nothing and
  // keeps ignoring the three signals (an ignored signal stays ignored across exec).
  const stubPath = path.join(root, 'stub-agent.sh');
  writeFileSync(
    stubPath,
    `#!/bin/sh
trap '' HUP INT TERM
echo $$ >> '${stubState}'/"$AGENT_CONSOLE_SESSION_ID".pids
echo "$1" >> '${stubState}'/"$AGENT_CONSOLE_SESSION_ID".args
head -c 4096 /dev/zero | tr '\\0' '.'
printf '\\n'
exec sleep 3600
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
    // `production` needs a built web client.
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

  const pidsOf = (sessionId: string): number[] => {
    try {
      return readFileSync(path.join(stubState, `${sessionId}.pids`), 'utf-8').trim().split('\n').map(Number);
    } catch {
      return [];
    }
  };
  const argsOf = (sessionId: string): string[] =>
    readFileSync(path.join(stubState, `${sessionId}.args`), 'utf-8').trimEnd().split('\n');

  let server: ReturnType<typeof Bun.spawn> | undefined;
  const started: string[] = [];
  try {
    server = Bun.spawn({
      cmd: ['bun', 'packages/server/src/index.ts'],
      cwd: REPO_ROOT,
      env: childEnv,
      stdout: Bun.file(path.join(root, 'server.log')),
      stderr: Bun.file(path.join(root, 'server.err.log')),
    });
    await waitFor('the server', () => fetch(`${baseUrl}/health`, { signal: deadline() }).then((r) => r.ok, () => false));

    const json = async (method: string, url: string, body?: unknown): Promise<unknown> => {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        signal: deadline(),
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) throw new SetupError(`${method} ${url}: ${res.status} ${await res.text()}`);
      return res.json();
    };

    const { agent } = (await json('POST', '/api/agents', {
      name: 'Stuck stub agent',
      commandTemplate: `${stubPath} first {{prompt}}`,
      continueTemplate: `${stubPath} continued`,
    })) as { agent: { id: string } };
    const repo = await createScratchGitRepo({ parentDir: root, name: 'repo-' });
    await repo.git(['branch', '-M', 'main']);
    const { repository } = (await json('POST', '/api/repositories', { path: repo.dir })) as {
      repository: { id: string };
    };
    const { session: parent } = (await json('POST', '/api/sessions', {
      type: 'quick',
      locationPath: workDir,
      agentId: agent.id,
    })) as { session: { id: string; workers: { id: string; type: string }[] } };
    started.push(parent.id);
    const parentWorkerId = parent.workers.find((w) => w.type === 'agent')?.id;
    if (!parentWorkerId) throw new SetupError('the parent has no agent worker');

    const callTool = await connectMcp(baseUrl);
    const delegated = await callTool('delegate_to_worktree', {
      repositoryId: repository.id,
      prompt: 'stay',
      branch: 'feat/stuck',
      title: 'stuck child',
      baseBranch: 'main',
      useRemote: false,
      agentId: agent.id,
      parentSessionId: parent.id,
      parentWorkerId,
    });
    if (delegated.isError) throw new SetupError(`delegate_to_worktree: ${delegated.text}`);
    const childId = (JSON.parse(delegated.text) as { sessionId: string }).sessionId;
    started.push(childId);

    await waitFor('both stubs', () => pidsOf(parent.id).length === 1 && pidsOf(childId).length === 1);
    const parentPid = pidsOf(parent.id)[0];
    const oldPid = pidsOf(childId)[0];
    check(alive(oldPid) && alive(parentPid), 'control: both agent processes run', { oldPid, parentPid });

    const self = await callTool('restart_agent', { sessionId: parent.id, fromSessionId: parent.id });
    check(
      self.isError && self.text.includes('cannot restart itself') && alive(parentPid),
      'a caller naming its own session is refused',
      self.text,
    );

    const answer = await callTool('restart_agent', { sessionId: childId, fromSessionId: parent.id });
    check(!answer.isError && answer.text.includes('restarted'), 'the parent restarts the child', answer.text);
    if (answer.isError) return 1;

    check(await within(() => !alive(oldPid)), 'the old process is gone', { oldPid });
    await waitFor('the new stub', () => pidsOf(childId).length === 2);
    const newPid = pidsOf(childId)[1];
    check(newPid !== oldPid && alive(newPid), 'a new process runs', { newPid });
    check(argsOf(childId).join(',') === 'first,continued', 'it was started by the continue template', argsOf(childId));
    check(alive(parentPid) && pidsOf(parent.id).length === 1, "the caller's process is untouched", { parentPid });
  } finally {
    for (const id of started.reverse()) {
      await fetch(`${baseUrl}/api/sessions/${id}`, { method: 'DELETE', signal: deadline() }).catch(() => {});
    }
    server?.kill('SIGTERM');
    await server?.exited;
    // The stubs ignore the usual signals: end any that outlived its session.
    for (const id of started) {
      for (const pid of pidsOf(id)) if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  }
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`COULD NOT RUN: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    },
  );
}
