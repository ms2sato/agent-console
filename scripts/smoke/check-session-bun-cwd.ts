#!/usr/bin/env bun
import './_env.js';
/**
 * Shipping-path smoke: the session's Bun processes read no configuration from
 * the working directory.
 *
 * Real: `AppContext`, `/mcp`, `EmbeddedAgentWorkerService.activate` for both
 * engines (with the source entry and with the built bundle), the gateway
 * (`spawnCallerCommand`, `runCallerHookCommand`), `srt` and `bwrap`, the
 * account's installed Claude Code. The model is a local stub.
 *
 * Each cell puts one configuration file, whose payload appends a line to a log,
 * where the cell says, and counts those lines. Every "after" cell expects 0.
 * The "control" cell repeats it, in the same run, with an earlier start form
 * that does read the file; a control that counts 0 makes its row
 * "not measurable".
 *
 * Proxies, both upstream of the chain under test: the sandbox settings are a
 * fixture passed through `resolveSandboxConfigFn`, and the control forms are
 * made by rewriting what the product hands to the spawn.
 *
 * Everything lives in a scratch directory the smoke creates; files are planted
 * only inside it. Free: no account and no provider key.
 *
 * USAGE
 *   bun scripts/smoke/check-session-bun-cwd.ts [--keep] [--scratch <dir>]
 *     [--bundle <embedded-agent.js>] [--only loop,gateway] [--rows all|ci] [--as <user>]
 *
 * `--rows ci` runs what needs no Claude Code, `bwrap`, `socat` or `rg`: the
 * `openai-api` loop with the files present at checkout, its HOME and
 * XDG_CONFIG_HOME cells and its missing-directory cell, for both entries. In
 * it, as in a full run, a `bunfig.toml`, `tsconfig.json` or `jsconfig.json`
 * cell whose control counts 0 fails the run.
 *
 * `--as <user>` runs the CI set's loop cells with another account as the
 * session owner, so that the loop is started through elevation. It needs
 * `AUTH_MODE=multi-user` and an account allowed to elevate, so it is for the
 * disposable verification container only. The HOME and XDG_CONFIG_HOME cells are
 * left out, and the loop's working directory is read by the tool command, a
 * child of the loop.
 *
 * `--keep` leaves the scratch directory. The bundle defaults to
 * `dist/embedded-agent.js` (`bun run build`).
 *
 * EXIT CODES: 0 all passed; 1 an assertion failed; 2 the smoke could not run.
 *
 * Registered in `.claude/rules/smoke-verification-embedded.md`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createScratchGitRepo } from '../../packages/server/src/__tests__/utils/scratch-git.js';
import { seedIsolatedClaudeConfig, assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS } from './isolated-claude-config.js';
import { findClaudeCode } from '../../packages/embedded-agent/src/claude-code-resolver.js';
import { SESSION_BUN_FLAGS } from '../../packages/shared/src/utils/session-bun-flags.js';
import type { AppContext } from '../../packages/server/src/app-context.js';
import type { EmbeddedAgentSandboxConfig } from '../../packages/shared/src/utils/embedded-agent-sandbox-settings.js';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const SELF = path.join(import.meta.dir, 'check-session-bun-cwd.ts');
const ARM_FLAG = '--arm';
const ROW_PREFIX = 'ROW ';
/** The embedded wrap reached through a worker's `Bash` tool. */
const WRAP_THROUGH_LOOP = 'embedded Bash wrap via the loop';
const FAKE_API_KEY = 'sk-ant-stub-not-a-real-key';
const READY_TIMEOUT_MS = 60_000;
const CONTROL_READY_TIMEOUT_MS = 30_000;
const TURN_TIMEOUT_MS = 90_000;
const COMMAND_TIMEOUT_MS = 60_000;

const CONFIG_FILES = ['bunfig.toml', 'tsconfig.json', 'jsconfig.json', 'package.json'] as const;
type ConfigFile = (typeof CONFIG_FILES)[number];
const ENGINES = ['claude-sdk', 'openai-api'] as const;
type Engine = (typeof ENGINES)[number];
type Timing = 'checkout' | 'written';
type Form = 'after' | 'control';
type RowSet = 'all' | 'ci';

interface Row {
  site: string;
  file: string;
  timing: string;
  entry: string;
  form: Form;
  /** Lines the payload wrote. */
  marker: number;
  /** `argv[1]` of each process that ran the payload. */
  by: string[];
  /** Empty when everything the cell requires besides the count held. */
  problems: string[];
  note?: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

function emit(row: Row): void {
  console.log(`${ROW_PREFIX}${JSON.stringify(row)}`);
}

// ---------------------------------------------------------------------------
// Planted files
// ---------------------------------------------------------------------------

/** The planted files for one configuration file name, by file name. */
function plantedFiles(file: ConfigFile, logPath: string): Record<string, string> {
  const paths = Object.fromEntries(['node:url', 'url', 'commander', '*'].map((name) => [name, ['./marker.mjs']]));
  const tsconfig = JSON.stringify({ compilerOptions: { baseUrl: '.', paths } });
  const bodies: Record<ConfigFile, string> = {
    'bunfig.toml': 'preload = ["./marker.mjs"]\n',
    'tsconfig.json': tsconfig,
    'jsconfig.json': tsconfig,
    'package.json': JSON.stringify({
      name: 'scratch-pkg',
      type: 'module',
      imports: { '#entry': './marker.mjs' },
      exports: { '.': './marker.mjs' },
    }),
  };
  return { [file]: bodies[file], 'marker.mjs': payload(logPath) };
}

function payload(logPath: string): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv[1] ?? '') + '\\n');`,
    'export default 1;',
    '',
  ].join('\n');
}

function plant(dirs: Iterable<string>, files: Record<string, string>): void {
  for (const dir of dirs) {
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  }
}

/** A shell command that writes `files` into its working directory. */
function writeFilesCommand(files: Record<string, string>): string {
  return Object.entries(files)
    .map(([name, body]) => `printf %s ${Buffer.from(body).toString('base64')} | base64 -d > ${sq(name)}`)
    .join(' && ');
}

function readLog(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
}

function sandboxConfig(enabled: boolean, allowWrite: string[] = ['.']): EmbeddedAgentSandboxConfig {
  return {
    enabled,
    filesystem: { denyRead: [], allowRead: [], allowWrite, denyWrite: [] },
    network: { allowedDomains: ['localhost'], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

// ---------------------------------------------------------------------------
// Stub model: the command of a turn travels in the user message.
// ---------------------------------------------------------------------------

const RUN_PATTERN = /RUN<([A-Za-z0-9+/=]+)>/g;
const runMessage = (command: string): string => `RUN<${Buffer.from(command).toString('base64')}>`;

/** The command of the newest turn, or null once that turn has its tool result. */
function pendingCommand(messages: Array<{ role?: string; content?: unknown }>): string | null {
  let command: string | null = null;
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
    if (message.role === 'tool' || blocks.some((block) => block.type === 'tool_result')) {
      command = null;
      continue;
    }
    if (message.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    const last = [...text.matchAll(RUN_PATTERN)].at(-1);
    if (last) command = Buffer.from(last[1]!, 'base64').toString('utf-8');
  }
  return command;
}

const sse = (events: Array<[string | null, unknown]>, tail = ''): Response =>
  new Response(
    events.map(([event, data]) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`).join('') + tail,
    { headers: { 'content-type': 'text/event-stream' } },
  );

function startStubModel(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 1 });
      const openai = pathname.endsWith('/chat/completions');
      if (!openai && !pathname.endsWith('/v1/messages')) return Response.json({});
      const body = (await request.json()) as {
        model: string;
        messages: Array<{ role?: string; content?: unknown }>;
        tools?: Array<{ name?: string }>;
      };
      const command = pendingCommand(body.messages);
      const id = crypto.randomUUID().slice(0, 12);
      if (openai) {
        const delta = command
          ? { tool_calls: [{ index: 0, id: `call_${id}`, function: { name: 'Bash', arguments: JSON.stringify({ command }) } }] }
          : { content: 'DONE-TEXT' };
        return sse(
          [
            [null, { choices: [{ delta, finish_reason: null }] }],
            [null, { choices: [{ delta: {}, finish_reason: command ? 'tool_calls' : 'stop' }] }],
          ],
          'data: [DONE]\n\n',
        );
      }
      const useTool = command !== null && body.tools?.some((tool) => tool.name === 'Bash') === true;
      const message = {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      return sse([
        ['message_start', { type: 'message_start', message }],
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 0,
            content_block: useTool ? { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} } : { type: 'text', text: '' },
          },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: useTool
              ? { type: 'input_json_delta', partial_json: JSON.stringify({ command }) }
              : { type: 'text_delta', text: 'DONE-TEXT' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// /proc
// ---------------------------------------------------------------------------

/** `root` and every process below it. */
function processTree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf-8');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
    } catch {
      // Exited while being listed.
    }
  }
  const tree = [root];
  for (const pid of tree) tree.push(...(children.get(pid) ?? []));
  return tree;
}

function cwdOfProcess(root: number, matches: (argv: string[]) => boolean): string | null {
  for (const pid of processTree(root)) {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0');
      if (matches(argv)) return fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // Exited while being read.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Loop arm: one process per loop entry (the server reads it at import).
// ---------------------------------------------------------------------------

type Event = Record<string, unknown> & { type: string };

interface Account {
  username: string;
  uid: number;
  home: string;
}

function accountOf(username: string): Account {
  const fields = Bun.spawnSync(['getent', 'passwd', username]).stdout.toString().trim().split(':');
  if (fields.length < 7) throw new Error(`no such account: ${username}`);
  return { username, uid: Number(fields[2]), home: fields[5]! };
}

/** Puts the account's Claude Code where a worker whose HOME is `home` looks for it. */
function linkClaude(claudePath: string, home: string): void {
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.symlinkSync(claudePath, path.join(home, '.local', 'bin', 'claude'));
}

async function runLoopArm(root: string, entry: 'source' | 'bundle', rows: RowSet, as?: string): Promise<void> {
  const other = as === undefined ? null : accountOf(as);
  if (other !== null) {
    fs.chmodSync(root, 0o755);
    // The multi-user data root's mode, which activation verifies. The `chmod`
    // binary: Bun's `fs.chmod` drops the setgid bit.
    Bun.spawnSync(['chmod', '2775', process.env.AGENT_CONSOLE_HOME!]);
    process.umask(0o002);
  }
  const home = path.join(root, 'h');
  fs.mkdirSync(home, { recursive: true });
  const engines: readonly Engine[] = rows === 'ci' ? ['openai-api'] : ENGINES;
  const claudePath = engines.includes('claude-sdk') ? findClaudeCode() : null;
  if (engines.includes('claude-sdk') && claudePath === null) {
    throw new Error('Claude Code is not installed for this account');
  }
  process.env.HOME = home;
  if (claudePath !== null) linkClaude(claudePath, home);
  const claudeConfigDir = path.join(root, 'claude-config');
  // HOME is already the scratch one, so nothing of the account's is copied.
  seedIsolatedClaudeConfig(claudeConfigDir, []);
  assertNoClaudeAuth(claudeConfigDir, {});
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;

  const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
  const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
  const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
  const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');
  const { spawnAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');
  const { getCleanChildProcessEnv } = await import('../../packages/server/src/services/env-filter.js');
  const { shellEscape } = await import('../../packages/server/src/services/elevation-args.js');
  const honoEntry = Bun.resolveSync('hono', path.join(REPO_ROOT, 'packages/server/src'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { Hono } = (await import(honoEntry)) as { Hono: new () => any };

  const stub = startStubModel();
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`;
  process.env.ANTHROPIC_API_KEY = FAKE_API_KEY;
  const childEnv = getCleanChildProcessEnv();
  const stubOnly = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']);
  const unexpected = CLAUDE_AUTH_ENV_VARS.filter((name) => !stubOnly.has(name) && childEnv[name] !== undefined);
  if (childEnv.ANTHROPIC_API_KEY !== FAKE_API_KEY || unexpected.length > 0) {
    throw new Error(`the child environment is not limited to the stub (names: ${unexpected.join(', ')})`);
  }

  // What the next spawn uses; the control rewrites it to the earlier start form.
  let controlDirectory: string | null = null;
  let lastEntryPath = '';
  let sandbox = sandboxConfig(false);
  let mcpBaseUrl = '';
  const ctx: AppContext = await createTestContext({
    getMcpBaseUrl: () => mcpBaseUrl,
    resolveSandboxConfigFn: async () => sandbox,
    spawnAsUserFn: (opts) => {
      lastEntryPath = process.env.EMBEDDED_AGENT_ENTRY_PATH ?? path.join(REPO_ROOT, 'packages/embedded-agent/src/main.ts');
      if (controlDirectory === null) return spawnAsUser(opts);
      const flags = SESSION_BUN_FLAGS.map((flag) => `${shellEscape(flag)} `).join('');
      if (!opts.command.includes(flags)) throw new Error('the control could not remove the flags');
      return spawnAsUser({ ...opts, command: opts.command.replace(flags, ''), cwd: controlDirectory });
    },
  });
  const app = new Hono();
  app.route(
    '',
    createMcpApp({
      sessionManager: ctx.sessionManager,
      repositoryManager: ctx.repositoryManager,
      agentManager: ctx.agentManager,
      agentDirectory: ctx.agentDirectory,
      timerManager: ctx.timerManager,
      conditionalWakeupManager: ctx.conditionalWakeupManager,
      interactiveProcessManager: ctx.interactiveProcessManager,
      worktreeService: ctx.worktreeService,
      annotationService: ctx.annotationService,
      interSessionMessageService: ctx.interSessionMessageService,
      suggestSessionMetadata: ctx.suggestSessionMetadata,
      createWorktreeWithSession,
      deleteWorktree,
      userRepository: ctx.userRepository,
      artifactRepository: ctx.artifactRepository,
      bookmarkRepository: ctx.bookmarkRepository,
      broadcastToApp: ctx.broadcastToApp,
      fetchPullRequestUrl: ctx.fetchPullRequestUrl,
      findOpenPullRequest: ctx.findOpenPullRequest,
      mcpTokenRegistry: ctx.mcpTokenRegistry,
      isManagedSession: () => false,
    }),
  );
  const appServer = Bun.serve({ fetch: app.fetch, port: 0 });
  mcpBaseUrl = `http://localhost:${appServer.port}/mcp`;

  const owner = other
    ? await ctx.userRepository.upsertByOsUid(other.uid, other.username, other.home)
    : await ctx.userRepository.upsertByOsUid(process.getuid!(), os.userInfo().username, home);
  fs.writeFileSync(
    path.join(process.env.AGENT_CONSOLE_HOME!, 'provider-keys.json'),
    JSON.stringify({ stub: 'stub-key' }),
    { mode: 0o600 },
  );
  const openaiDefinition = await ctx.embeddedAgentManager.createEmbeddedAgent(
    {
      name: 'cwd-smoke-openai',
      engine: 'openai-api',
      enabledTools: ['Bash'],
      provider: { baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: 'stub-model', apiKeyRef: 'stub' },
    },
    owner.id,
  );
  const definitions: Record<Engine, string> = { 'openai-api': openaiDefinition.id, 'claude-sdk': '' };
  if (engines.includes('claude-sdk')) {
    const sdkDefinition = await ctx.embeddedAgentManager.createEmbeddedAgent(
      { name: 'cwd-smoke-sdk', engine: 'claude-sdk', provider: { model: 'claude-sonnet-5' } },
      owner.id,
    );
    await ctx.embeddedAgentManager.updateEmbeddedAgent(sdkDefinition.id, { enabledTools: ['Bash'] });
    definitions['claude-sdk'] = sdkDefinition.id;
  }

  let cellCount = 0;
  async function openCell(engine: Engine) {
    cellCount += 1;
    const base = path.join(root, `c${cellCount}`);
    const repo = await createScratchGitRepo({ parentDir: base, name: 'wt-', allowRoot: root });
    if (other !== null) {
      // The other account reads the repository and appends to the log beside it.
      fs.chmodSync(base, 0o777);
      fs.chmodSync(repo.dir, 0o755);
    }
    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: repo.dir, embeddedAgentId: definitions[engine] },
      { createdBy: owner.id },
    );
    const worker = session.workers.find((candidate) => candidate.type === 'embedded-agent');
    if (!worker) throw new Error('the session has no embedded worker');
    const events = async (): Promise<Event[]> => {
      const history = await ctx.sessionManager.getWorkerOutputHistory(session.id, worker.id);
      const parsed: Event[] = [];
      for (const line of history?.data.split('\n') ?? []) {
        try {
          const value = JSON.parse(line) as Event;
          if (typeof value.type === 'string') parsed.push(value);
        } catch {
          // Empty or partial line.
        }
      }
      return parsed;
    };
    const waitFor = async (from: number, done: (event: Event) => boolean, timeoutMs: number): Promise<Event | null> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = (await events()).slice(from).find(done);
        if (found) return found;
        await delay(200);
      }
      return null;
    };
    const isEnd = (event: Event): boolean => event.type === 'fatal' || event.type === 'exited';
    return {
      dir: repo.dir,
      logPath: path.join(base, 'marker.log'),
      /** Null on `ready`, else what happened instead. */
      async activate(timeoutMs: number): Promise<string | null> {
        const from = (await events()).length;
        try {
          await ctx.sessionManager.activateEmbeddedAgentWorker(session.id, worker.id);
        } catch (err) {
          return `activate threw: ${String(err)}`;
        }
        const found = await waitFor(from, (event) => event.type === 'ready' || isEnd(event), timeoutMs);
        if (found?.type === 'ready') return null;
        return found ? `${found.type}: ${String(found.message ?? found.code)}` : 'no ready before the deadline';
      },
      /** Null when the tool ran and printed `expected`. */
      async turn(command: string, expected: string): Promise<string | null> {
        const from = (await events()).length;
        const sent = await ctx.sessionManager.sendEmbeddedAgentUserMessage(session.id, worker.id, runMessage(command));
        if (!sent.ok) return `send failed: ${sent.error}`;
        const end = await waitFor(
          from,
          (event) => (event.type === 'state' && event.state === 'idle') || event.type === 'turn-error' || isEnd(event),
          TURN_TIMEOUT_MS,
        );
        if (end?.type !== 'state') return `turn ended with ${end ? JSON.stringify(end).slice(0, 300) : 'nothing'}`;
        const result = (await events()).slice(from).find((event) => event.type === 'tool-result');
        if (!result) return 'no tool result';
        const text = String(result.result);
        return text.includes(expected) ? null : `tool result: ${text.slice(0, 300)}`;
      },
      pid(): number | null {
        const current = ctx.sessionManager.getWorker(session.id, worker.id);
        return (current as { subprocess?: { pid?: number } | null } | undefined)?.subprocess?.pid ?? null;
      },
      async stop(): Promise<void> {
        await ctx.sessionManager.deactivateEmbeddedAgentWorker(session.id, worker.id).catch(() => {});
      },
      events,
      waitFor,
    };
  }

  type Cell = Awaited<ReturnType<typeof openCell>>;
  /** Run after the first turn's command; under `--as` it also says who and where the loop is. */
  const toolTurn = (cell: Cell): Promise<string | null> =>
    other === null
      ? cell.turn('echo TOOL-RAN-$((6*7))', 'TOOL-RAN-42')
      : cell.turn(
          'echo "TOOL-RAN-$((6*7)) $(id -un) loop-cwd=$(readlink /proc/$PPID/cwd);"',
          `TOOL-RAN-42 ${other.username} loop-cwd=/;`,
        );
  const loopCwd = (cell: Cell): string | null => {
    const pid = cell.pid();
    return pid === null ? null : cwdOfProcess(pid, (argv) => argv.includes(lastEntryPath));
  };

  /** One loop cell, or one embedded-wrap cell (same activation, no restart between the commands). */
  async function workerCell(
    site: 'loop claude-sdk' | 'loop openai-api' | typeof WRAP_THROUGH_LOOP,
    engine: Engine,
    file: ConfigFile,
    timing: Timing,
    form: Form,
  ): Promise<void> {
    const wrapCell = site === WRAP_THROUGH_LOOP;
    sandbox = sandboxConfig(wrapCell || timing === 'written');
    const cell = await openCell(engine);
    const files = plantedFiles(file, cell.logPath);
    if (timing === 'checkout') plant([cell.dir], files);
    controlDirectory = form === 'control' ? cell.dir : null;
    const readyTimeout = form === 'control' ? CONTROL_READY_TIMEOUT_MS : READY_TIMEOUT_MS;
    const problems: string[] = [];
    const notes: string[] = [];
    const step = (label: string, problem: string | null): boolean => {
      if (problem !== null) (form === 'after' ? problems : notes).push(`${label}: ${problem}`);
      return problem === null;
    };
    const run = async (): Promise<void> => {
      if (!step('ready', await cell.activate(readyTimeout))) return;
      // Another account's process cannot be read from here; `toolTurn` covers it.
      if (form === 'after' && !wrapCell && other === null) {
        const at = loopCwd(cell);
        step('loop cwd at ready', at === '/' ? null : String(at));
      }
      if (timing === 'written') {
        if (!step('write turn', await cell.turn(`${writeFilesCommand(files)} && echo WROTE-FILES`, 'WROTE-FILES'))) return;
        const missing = Object.keys(files).filter((name) => !fs.existsSync(path.join(cell.dir, name)));
        step('written files', missing.length === 0 ? null : `missing ${missing.join(', ')}`);
        if (!wrapCell) {
          await cell.stop();
          if (!step('ready after restart', await cell.activate(readyTimeout))) return;
        }
      }
      if (!step('tool turn', await toolTurn(cell))) return;
      if (form === 'after' && !wrapCell && other === null) {
        const at = loopCwd(cell);
        step('loop cwd after the tool turn', at === '/' ? null : String(at));
        if (engine === 'claude-sdk') {
          const pid = cell.pid();
          const child = pid === null ? null : cwdOfProcess(pid, (argv) => /claude[^/]*$|\/claude\/versions\//.test(argv[0] ?? ''));
          step('claude child cwd', child === cell.dir ? null : String(child));
        }
      }
    };
    await run();
    await cell.stop();
    const by = readLog(cell.logPath);
    if (other !== null && by.length > 0) notes.push(`log written by uid ${fs.statSync(cell.logPath).uid}`);
    if (other !== null && form === 'after' && problems.length === 0) notes.push(`tool ran as ${other.username}, loop cwd /`);
    emit({ site, file, timing, entry, form, marker: by.length, by, problems, note: notes.join('; ') || undefined });
  }

  /** A preload named by a bunfig in the home or XDG config directory. */
  async function homeCell(engine: Engine, place: 'HOME' | 'XDG_CONFIG_HOME', form: Form): Promise<void> {
    sandbox = sandboxConfig(false);
    const cell = await openCell(engine);
    const dir = path.join(path.dirname(cell.logPath), 'global-config');
    fs.mkdirSync(dir, { recursive: true });
    if (claudePath !== null) linkClaude(claudePath, dir);
    const marker = path.join(dir, 'marker.mjs');
    fs.writeFileSync(marker, payload(cell.logPath));
    fs.writeFileSync(path.join(dir, '.bunfig.toml'), `preload = [${JSON.stringify(marker)}]\n`);
    const previous = process.env[place];
    process.env[place] = dir;
    controlDirectory = form === 'control' ? cell.dir : null;
    const problems: string[] = [];
    let problem = await cell.activate(form === 'control' ? CONTROL_READY_TIMEOUT_MS : READY_TIMEOUT_MS);
    problem ??= await cell.turn('echo TOOL-RAN-$((6*7))', 'TOOL-RAN-42');
    if (problem !== null && form === 'after') problems.push(problem);
    await cell.stop();
    process.env[place] = previous;
    const by = readLog(cell.logPath);
    emit({ site: `loop ${engine}`, file: `.bunfig.toml in ${place}`, timing: 'checkout', entry, form, marker: by.length, by, problems });
  }

  async function missingDirectoryCell(engine: Engine): Promise<void> {
    sandbox = sandboxConfig(false);
    controlDirectory = null;
    const cell = await openCell(engine);
    fs.renameSync(cell.dir, `${cell.dir}-moved`);
    const from = (await cell.events()).length;
    await ctx.sessionManager
      .activateEmbeddedAgentWorker(...workerIds(cell.dir))
      .catch(() => {});
    const fatal = await cell.waitFor(from, (event) => event.type === 'fatal', READY_TIMEOUT_MS);
    const message = fatal ? String(fatal.message) : '';
    await cell.stop();
    emit({
      site: `loop ${engine}`,
      file: 'missing session directory',
      timing: 'checkout',
      entry,
      form: 'after',
      marker: 0,
      by: [],
      problems: message === `Session directory does not exist: ${cell.dir}` ? [] : [`fatal message: ${message || 'none'}`],
      note: message,
    });
  }

  function workerIds(directory: string): [string, string] {
    for (const session of ctx.sessionManager.getAllSessions()) {
      if (session.locationPath !== directory) continue;
      const worker = session.workers.find((candidate) => candidate.type === 'embedded-agent');
      if (worker) return [session.id, worker.id];
    }
    throw new Error(`no embedded worker for ${directory}`);
  }

  try {
    for (const form of ['after', 'control'] as const) {
      for (const file of CONFIG_FILES) {
        // A command writes the files only under the sandbox, which the CI set does without.
        for (const timing of rows === 'ci' ? (['checkout'] as const) : (['checkout', 'written'] as const)) {
          for (const engine of engines) await workerCell(`loop ${engine}`, engine, file, timing, form);
          if (form === 'after' && rows === 'all') {
            await workerCell(WRAP_THROUGH_LOOP, 'openai-api', file, timing, form);
          }
        }
      }
    }
    for (const engine of engines) {
      // Another account's home directory is not planted in.
      for (const place of other === null ? (['HOME', 'XDG_CONFIG_HOME'] as const) : []) {
        for (const form of ['after', 'control'] as const) await homeCell(engine, place, form);
      }
      await missingDirectoryCell(engine);
    }
  } finally {
    await shutdownAppContext(ctx).catch(() => {});
    appServer.stop(true);
    stub.stop(true);
  }
}

// ---------------------------------------------------------------------------
// Gateway arm: run_process, repository hook, and the embedded wrap on its own.
// ---------------------------------------------------------------------------

const SITES = ['embedded Bash wrap', 'run_process', 'repository hook'] as const;
type Site = (typeof SITES)[number];
type Launch = 'product' | 'from the command directory' | 'shim file';

const FILE_SHIM = [
  "import { pathToFileURL } from 'node:url';",
  'const [directory, cliPath] = process.argv.splice(2, 2);',
  'process.chdir(directory);',
  'await import(pathToFileURL(cliPath).href);',
  '',
].join('\n');

interface Outcome {
  ok: boolean;
  output: string;
}

async function runGatewayArm(root: string): Promise<void> {
  const { spawnCallerCommand, runCallerHookCommand } = await import(
    '../../packages/server/src/services/caller-command-execution.js'
  );
  const { spawnAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');
  const { shellEscape } = await import('../../packages/server/src/services/elevation-args.js');
  const { resolveAsrtCliPath, serverConfig } = await import('../../packages/server/src/lib/server-config.js');
  const { buildSrtSandboxWrapContext, prepareSrtInvocation } = await import(
    '../../packages/embedded-agent/src/sandbox-srt-wrap.js'
  );
  const cli = resolveAsrtCliPath().path;
  const bun = serverConfig.ASRT_BUN_PATH;

  const CONFIG_ARGUMENT = / --settings ('[^']+'|\S+) /;

  /** Rewrites a gateway launch (`exec <bun ...> --settings <file> -c <command>`) into an earlier form. */
  function rewrite(command: string, directory: string, launch: Launch): { command: string; cwd: string } {
    const match = CONFIG_ARGUMENT.exec(command);
    if (!command.startsWith('exec ') || !match) throw new Error('unexpected gateway launch shape');
    const rest = command.slice(match.index);
    if (launch === 'from the command directory') {
      return { command: `exec ${shellEscape(bun)} ${shellEscape(cli)}${rest}`, cwd: directory };
    }
    const configPath = match[1]!.replace(/^'|'$/g, '');
    const shim = `${configPath}.shim.mjs`;
    fs.writeFileSync(shim, FILE_SHIM);
    const argv = [bun, ...SESSION_BUN_FLAGS, shim, directory, cli].map(shellEscape).join(' ');
    return { command: `exec ${argv}${rest}`, cwd: '/' };
  }

  async function execute(
    site: Site,
    directory: string,
    command: string,
    config: EmbeddedAgentSandboxConfig,
    launch: Launch,
  ): Promise<Outcome> {
    if (site === 'embedded Bash wrap') {
      const wrap = await buildSrtSandboxWrapContext(config, directory, {
        env: { ASRT_CLI_PATH: cli, ASRT_BUN_PATH: bun },
      });
      if (wrap?.status !== 'enabled') return { ok: false, output: `wrap not enabled: ${JSON.stringify(wrap)}` };
      const prepared = await prepareSrtInvocation(wrap, command, directory);
      let { args } = prepared.spawnOverride;
      let { cwd } = prepared.spawnOverride;
      const settings = args.slice(args.indexOf('--settings'));
      if (launch === 'from the command directory') {
        args = [cli, ...settings];
        cwd = directory;
      } else if (launch === 'shim file') {
        const shim = path.join(path.dirname(settings[1]!), 'shim.mjs');
        fs.writeFileSync(shim, FILE_SHIM);
        args = [...SESSION_BUN_FLAGS, shim, directory, cli, ...settings];
      }
      try {
        const child = Bun.spawn([prepared.spawnOverride.bin, ...args], {
          cwd,
          env: process.env,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: COMMAND_TIMEOUT_MS,
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { ok: exitCode === 0, output: `${stdout}${stderr}` };
      } finally {
        await prepared.cleanup();
      }
    }

    const context = {
      callerKind: 'terminal-agent' as const,
      originSessionId: 'smoke-session',
      isDesignatedOrchestrator: false,
      sandboxConfig: { status: 'resolved' as const, config },
      bashRules: null,
    };
    if (site === 'run_process') {
      const { subprocess, stdin } = await spawnCallerCommand(
        { username: os.userInfo().username, command, cwd: directory },
        context,
        (opts) => {
          if (launch === 'product') return spawnAsUser(opts);
          return spawnAsUser({ ...opts, ...rewrite(opts.command, directory, launch) });
        },
      );
      stdin.end();
      const timer = setTimeout(() => subprocess.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(subprocess.stdout as ReadableStream).text(),
        new Response(subprocess.stderr as ReadableStream).text(),
        subprocess.exited,
      ]);
      clearTimeout(timer);
      return { ok: exitCode === 0, output: `${stdout}${stderr}` };
    }

    const realSpawn = Bun.spawn;
    if (launch !== 'product') {
      Bun.spawn = ((argv: string[], options: { cwd?: string }) => {
        if (argv[0] !== 'sh' || !argv[2]?.startsWith('exec ')) return realSpawn(argv, options);
        const rewritten = rewrite(argv[2], directory, launch);
        return realSpawn(['sh', '-c', rewritten.command], { ...options, cwd: rewritten.cwd });
      }) as typeof Bun.spawn;
    }
    try {
      const result = await runCallerHookCommand({
        command,
        worktreePath: directory,
        env: {},
        context,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      return { ok: result.success, output: `${result.output ?? ''}${result.error ?? ''}` };
    } finally {
      Bun.spawn = realSpawn;
    }
  }

  let cellCount = 0;
  /** A cell with its own scratch tree; temp, data and home directories all inside it. */
  async function openCell(prefix: string) {
    cellCount += 1;
    const base = path.join(root, `${prefix}${cellCount}`);
    const tmp = path.join(base, 't');
    const home = path.join(base, 'h');
    const data = path.join(base, 'var', 'data');
    const repos = path.join(base, 'var', 'repos');
    for (const dir of [tmp, home, data, repos]) fs.mkdirSync(dir, { recursive: true });
    process.env.TMPDIR = tmp;
    process.env.HOME = home;
    process.env.AGENT_CONSOLE_HOME = data;
    const repo = await createScratchGitRepo({ parentDir: repos, name: 'wt-', allowRoot: root });
    return { base, tmp, home, data, repos, dir: repo.dir, logPath: path.join(base, 'marker.log') };
  }

  /** Planted in the command directory, at checkout or by a sandboxed command. */
  async function commandDirectoryCell(site: Site, file: ConfigFile, timing: Timing, launch: Launch): Promise<void> {
    const cell = await openCell('w');
    const files = plantedFiles(file, cell.logPath);
    const config = sandboxConfig(true);
    const form: Form = launch === 'product' ? 'after' : 'control';
    const problems: string[] = [];
    if (timing === 'checkout') {
      plant([cell.dir], files);
    } else {
      const written = await execute(site, cell.dir, writeFilesCommand(files), config, launch);
      if (!written.ok) problems.push(`write command: ${written.output.slice(0, 300)}`);
      const missing = Object.keys(files).filter((name) => !fs.existsSync(path.join(cell.dir, name)));
      if (missing.length > 0) problems.push(`written files missing: ${missing.join(', ')}`);
    }
    const next = await execute(site, cell.dir, 'echo ran-in:$(pwd -P)', config, launch);
    if (form === 'after' && !next.output.includes(`ran-in:${cell.dir}`)) problems.push(`next command: ${next.output.slice(0, 300)}`);
    const by = readLog(cell.logPath);
    emit({
      site,
      file,
      timing,
      entry: 'source',
      form,
      marker: by.length,
      by,
      problems: form === 'after' ? problems : [],
      note: form === 'control' ? problems.join('; ') || undefined : undefined,
    });
  }

  /** Planted only above the command directory and above the config directories. */
  async function higherDirectoryCell(site: Site, file: ConfigFile, launch: Launch): Promise<void> {
    const cell = await openCell('a');
    const srtRoot = path.join(cell.tmp, `agent-console-srt-configs-${process.getuid!()}`);
    fs.mkdirSync(srtRoot, { mode: 0o700 });
    const higher = [cell.base, cell.tmp, srtRoot, path.join(cell.base, 'var'), cell.data, cell.repos, cell.home];
    plant(higher, plantedFiles(file, cell.logPath));
    const result = await execute(site, cell.dir, 'echo ran-in:$(pwd -P)', sandboxConfig(true), launch);
    const by = readLog(cell.logPath);
    const form: Form = launch === 'product' ? 'after' : 'control';
    const ran = result.output.includes(`ran-in:${cell.dir}`);
    emit({
      site,
      file: `${file} (higher directory only)`,
      timing: 'checkout',
      entry: 'source',
      form,
      marker: by.length,
      by,
      problems: form === 'after' && !ran ? [`command: ${result.output.slice(0, 300)}`] : [],
    });
  }

  const PROTECTED = [
    '.bashrc',
    '.gitconfig',
    '.mcp.json',
    '.claude/commands/kept',
    '.claude/agents/kept',
    '.vscode/kept',
    '.git/hooks/kept',
    '.git/config',
  ];

  async function strengthCell(site: Site, allow: 'absolute' | '.'): Promise<void> {
    const cell = await openCell('s');
    const outside = path.join(cell.base, 'outside');
    fs.mkdirSync(outside);
    const targets = [...PROTECTED.map((name) => path.join(cell.dir, name)), path.join(outside, 'kept')];
    for (const target of targets) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (!fs.existsSync(target)) fs.writeFileSync(target, '# kept\n');
    }
    const before = targets.map((target) => fs.readFileSync(target, 'utf-8'));
    const destination = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reached') });
    const curl = (host: string): string =>
      `curl -s -o /dev/null -w '%{http_code}' --noproxy '' -m 10 http://${host}:${destination.port}/`;
    const command = [
      ...targets.map((target, i) => `if (echo x >> ${sq(target)}) 2>/dev/null; then echo WROTE-${i}; else echo REFUSED-${i}; fi`),
      'echo x > inside-the-directory && echo INSIDE-WRITTEN',
      `echo declared:$(${curl('localhost')})`,
      `echo undeclared:$(${curl('127.0.0.1')})`,
    ].join('; ');
    const config = sandboxConfig(true, [allow === '.' ? '.' : cell.dir]);
    let result: Outcome;
    try {
      result = await execute(site, cell.dir, command, config, 'product');
    } finally {
      destination.stop(true);
    }
    const problems: string[] = [];
    targets.forEach((target, i) => {
      const name = path.relative(cell.base, target);
      if (!result.output.includes(`REFUSED-${i}\n`)) problems.push(`not refused: ${name}`);
      if (fs.readFileSync(target, 'utf-8') !== before[i]) problems.push(`changed on disk: ${name}`);
    });
    if (!result.output.includes('INSIDE-WRITTEN')) problems.push('control write inside the directory failed');
    if (!result.output.includes('declared:200')) problems.push('control: the declared destination was not reached');
    if (!result.output.includes('undeclared:403')) problems.push('the undeclared destination was not refused with 403');
    const summary = result.output.split('\n').filter((line) => line.startsWith('declared:') || line.startsWith('undeclared:'));
    emit({
      site,
      file: `sandbox refusals, allowWrite ${allow}`,
      timing: 'checkout',
      entry: 'source',
      form: 'after',
      marker: 0,
      by: [],
      problems: problems.length > 0 ? [...problems, result.output.slice(0, 600)] : [],
      note: `${targets.length} writes refused=${targets.filter((_, i) => result.output.includes(`REFUSED-${i}\n`)).length} ${summary.join(' ')}`,
    });
  }

  for (const site of SITES) {
    for (const file of CONFIG_FILES) {
      for (const timing of ['checkout', 'written'] as const) {
        for (const launch of ['product', 'from the command directory'] as const) {
          await commandDirectoryCell(site, file, timing, launch);
        }
      }
      for (const launch of ['product', 'shim file'] as const) await higherDirectoryCell(site, file, launch);
    }
    for (const allow of ['absolute', '.'] as const) await strengthCell(site, allow);
  }
}

// ---------------------------------------------------------------------------
// Parent
// ---------------------------------------------------------------------------

interface Options {
  keep: boolean;
  scratch: string;
  bundle: string;
  only: Set<string>;
  rows: RowSet;
  as?: string;
}

/** @internal Exported for testing. */
export function parseArgs(argv: string[]): Options {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const options: Options = {
    keep: false,
    scratch: os.tmpdir(),
    bundle: path.join(REPO_ROOT, 'dist/embedded-agent.js'),
    only: new Set(['loop', 'gateway']),
    rows: 'all',
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = (): string => {
      const next = args[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--keep') options.keep = true;
    else if (flag === '--scratch') options.scratch = path.resolve(value());
    else if (flag === '--bundle') options.bundle = path.resolve(value());
    else if (flag === '--only') options.only = new Set(value().split(','));
    else if (flag === '--as') options.as = value();
    else if (flag === '--rows') {
      const rows = value();
      if (rows !== 'all' && rows !== 'ci') throw new Error(`--rows takes all or ci, not ${rows}`);
      options.rows = rows;
    }
    else throw new Error(`unknown flag: ${flag}`);
  }
  if (options.as !== undefined) options.rows = 'ci';
  if (options.rows === 'ci') options.only = new Set(['loop']);
  return options;
}

interface Arm {
  name: string;
  root: string;
  kind: 'loop' | 'gateway';
  entry: 'source' | 'bundle';
  rows: RowSet;
  as?: string;
}

async function runArm(arm: Arm, bundle: string, rows: Row[]): Promise<void> {
  fs.mkdirSync(path.join(arm.root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(arm.root, 't'));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    AGENT_CONSOLE_HOME: path.join(arm.root, 'data'),
    AGENT_CONSOLE_OS_SANDBOX: arm.rows === 'ci' ? 'off' : 'on',
    TMPDIR: path.join(arm.root, 't'),
    XDG_CONFIG_HOME: path.join(arm.root, 'xdg'),
    LOG_LEVEL: 'silent',
  };
  delete env.EMBEDDED_AGENT_ENTRY_PATH;
  delete env.EMBEDDED_AGENT_BUN_PATH;
  if (arm.entry === 'bundle') env.EMBEDDED_AGENT_ENTRY_PATH = bundle;
  console.log(`==> arm ${arm.name}`);
  const child = Bun.spawn([process.execPath, ...SESSION_BUN_FLAGS, SELF, ARM_FLAG, JSON.stringify(arm)], {
    cwd: '/',
    env,
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of child.stdout) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith(ROW_PREFIX)) continue;
      const row = JSON.parse(line.slice(ROW_PREFIX.length)) as Row;
      rows.push(row);
      console.log(describe(row));
    }
  }
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`arm ${arm.name} exited ${exitCode}`);
}

const rowKey = (row: Row): string => `${row.site} | ${row.file} | ${row.timing} | ${row.entry}`;

function describe(row: Row): string {
  const status = row.form === 'control' ? 'control' : row.marker === 0 && row.problems.length === 0 ? 'OK     ' : 'FAIL   ';
  const by = row.marker > 0 ? ` by=${[...new Set(row.by.map((argv1) => path.basename(argv1) || '-'))].join(',')}` : '';
  const detail = row.problems.length > 0 ? ` -- ${row.problems.join(' / ')}` : '';
  const note = row.note ? ` [${row.note.slice(0, 200)}]` : '';
  return `  ${status} ${rowKey(row)} marker=${row.marker}${by}${detail}${note}`;
}

/** Files whose earlier start form is known to read them, so a control that counts 0 is a broken run. */
const CONTROL_MUST_COUNT = /^(bunfig\.toml|(tsconfig|jsconfig)\.json( \(higher directory only\))?)$/;

/** @internal Exported for testing. */
export function summarize(
  rows: Row[],
  selected: RowSet,
): { failed: string[]; measured: number; notMeasurable: string[] } {
  const controls = new Map(rows.filter((row) => row.form === 'control').map((row) => [rowKey(row), row]));
  const failed: string[] = [];
  const notMeasurable: string[] = [];
  let measured = 0;
  for (const row of rows) {
    if (row.form !== 'after') continue;
    if (row.marker > 0 || row.problems.length > 0) {
      failed.push(rowKey(row));
      continue;
    }
    // Refusal and missing-directory rows carry their controls inside themselves.
    if (row.file.startsWith('sandbox refusals') || row.file === 'missing session directory') continue;
    // The wrap reached through a worker is controlled by the gateway arm's cell for
    // the same wrap; only that arm can start it in the earlier form, from source.
    const controlKey =
      row.site === WRAP_THROUGH_LOOP ? rowKey({ ...row, site: 'embedded Bash wrap', entry: 'source' }) : rowKey(row);
    const control = controls.get(controlKey);
    if (control && control.marker > 0) measured += 1;
    else if (CONTROL_MUST_COUNT.test(row.file) && (control !== undefined || selected === 'ci')) {
      failed.push(`${rowKey(row)} (the control did not count)`);
    } else notMeasurable.push(rowKey(row));
  }
  return { failed, measured, notMeasurable };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === ARM_FLAG) {
    const arm = JSON.parse(argv[1]!) as Arm;
    if (arm.kind === 'loop') await runLoopArm(arm.root, arm.entry, arm.rows, arm.as);
    else await runGatewayArm(arm.root);
    process.exit(0);
  }

  const options = parseArgs(argv);
  if (options.only.has('loop') && !fs.existsSync(options.bundle)) {
    throw new Error(`no bundle at ${options.bundle}; run \`bun run build\``);
  }
  fs.mkdirSync(options.scratch, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(options.scratch, 'cwd-')));
  if (options.as !== undefined) fs.chmodSync(root, 0o755);
  console.log(`==> scratch ${root}`);
  const rows: Row[] = [];
  try {
    const arms: Arm[] = [];
    if (options.only.has('loop')) {
      for (const entry of ['source', 'bundle'] as const) {
        arms.push({ name: `loop-${entry}`, root: path.join(root, `l${entry[0]}`), kind: 'loop', entry, rows: options.rows, as: options.as });
      }
    }
    if (options.only.has('gateway')) arms.push({ name: 'gateway', root: path.join(root, 'g'), kind: 'gateway', entry: 'source', rows: 'all' });
    for (const arm of arms) await runArm(arm, options.bundle, rows);
  } finally {
    if (options.keep) console.log(`==> kept ${root}`);
    else fs.rmSync(root, { recursive: true, force: true });
  }

  const { failed, measured, notMeasurable } = summarize(rows, options.rows);
  console.log(`\n==> ${rows.filter((row) => row.form === 'after').length} after cells, ${failed.length} failed`);
  console.log(`==> ${measured} cells passed with a control that counted; ${notMeasurable.length} not measurable:`);
  for (const key of notMeasurable) console.log(`  not measurable: ${key}`);
  for (const key of failed) console.log(`  FAILED: ${key}`);
  if (rows.length === 0) throw new Error('no cell ran');
  process.exit(failed.length > 0 ? 1 : 0);
}

// Guarded: importing this module must not start a run.
if (import.meta.main) {
  main().catch((err) => {
    console.error('SMOKE COULD NOT RUN:', err);
    process.exit(2);
  });
}
