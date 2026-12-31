/**
 * Real-CLI smoke: a background task's result does not end the person's turn.
 *
 * A real `SdkEngine` drives the real `claude` CLI against a stub Messages API
 * (`stub-anthropic-api.ts`), so nothing is billed. Two orders:
 *   - resume: the session is resumed after a background task was left running;
 *   - live: a message is sent while the CLI writes its reply to a finished task.
 * In each, a second and a third message are sent, and each answer must arrive
 * inside its own turn, followed by its result, before `state: idle`.
 *
 * The CLI gets an allowlisted environment, a scratch HOME and a scratch
 * CLAUDE_CONFIG_DIR: the script re-runs itself as a child with exactly that.
 * Request bodies hold host instruction files, so neither they nor any path is
 * ever printed; only this script's own markers are.
 *
 * The scratch directory is left in place.
 *
 * Usage: bun scripts/smoke/check-claude-sdk-background-result.ts
 * Exit: 0 all passed, 1 a check failed, 2 the smoke could not run.
 */
import './_env.js';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, type SDKMessage } from '../../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk';
import { SdkEngine } from '../../packages/embedded-agent/src/sdk-engine.js';
import { assertNoClaudeAuth, seedIsolatedClaudeConfig } from './isolated-claude-config.js';
import { startStubAnthropicApi } from './stub-anthropic-api.js';

const STUB_API_KEY = 'sk-ant-stub-not-a-key';
const CHILD_FLAG = '--child';
const CLAUDE_PATH_ENV = 'SMOKE_CLAUDE_PATH';
const ROOT_ENV = 'SMOKE_ROOT';
const WAIT_MS = 90_000;
const CHILD_TIMEOUT_MS = 480_000;
/** How long the stub holds its reply to a finished task: the next message is sent meanwhile. */
const TASK_REPLY_DELAY_MS = 4000;
const ANSWER_DELAY_MS = 1000;

class SetupError extends Error {}

let failures = 0;
function check(ok: boolean, what: string): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}`);
}

async function waitFor(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new SetupError(`timed out after ${WAIT_MS} ms waiting for ${what}`);
    await Bun.sleep(100);
  }
}

/** The text of the last user message of a Messages request, tool results included. */
function lastUserMessage(body: string): { hasToolResult: boolean; text: string } {
  type Block = { type: string; text?: string; content?: unknown };
  const { messages } = JSON.parse(body) as { messages: Array<{ role: string; content: string | Block[] }> };
  const content = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return {
    hasToolResult: blocks.some((b) => b.type === 'tool_result'),
    text: blocks.map((b) => b.text ?? '').join(' '),
  };
}

const isTaskNotice = (text: string) => text.includes('<task-notification>') && !text.includes('SMOKE-PROMPT-');

/** What the engine sent and emitted and which results arrived, in one order. */
export type Entry =
  | { kind: 'sent'; turn: string }
  | { kind: 'pushed'; uuid: string | undefined }
  | { kind: 'answer'; turnId: string; text: string }
  | { kind: 'result'; fromTask: boolean; messageUuid: string | undefined }
  | { kind: 'idle' }
  | { kind: 'turn-error' };

function createScenario(claudeCodePath: string, cwd: string) {
  const timeline: Entry[] = [];
  const engines: SdkEngine[] = [];
  let sessionId = '';

  const observing: typeof query = (params) => {
    const { prompt } = params;
    const live = query({
      ...params,
      prompt:
        typeof prompt === 'string'
          ? prompt
          : (async function* () {
              for await (const message of prompt) {
                timeline.push({ kind: 'pushed', uuid: message.uuid });
                yield message;
              }
            })(),
    });
    const source = live[Symbol.asyncIterator]();
    live[Symbol.asyncIterator] = async function* () {
      for (;;) {
        const next = await source.next();
        if (next.done) return;
        const message: SDKMessage = next.value;
        if (message.type === 'result') {
          timeline.push({
            kind: 'result',
            fromTask: message.origin?.kind === 'task-notification',
            messageUuid: 'user_message_uuid' in message ? message.user_message_uuid : undefined,
          });
        }
        yield message;
      }
    };
    return live;
  };

  return {
    timeline,
    sessionId: () => sessionId,
    engine(resume?: string): SdkEngine {
      const engine = new SdkEngine({
        cwd,
        claudeCodePath,
        model: 'claude-sonnet-5',
        mcp: { baseUrl: 'http://127.0.0.1:9/mcp', token: 'none' },
        emit: (event) => {
          if (event.type === 'sdk-session-id') sessionId = event.sdkSessionId;
          else if (event.type === 'assistant-message') {
            timeline.push({ kind: 'answer', turnId: event.turnId, text: event.text });
          } else if (event.type === 'state' && event.state === 'idle') timeline.push({ kind: 'idle' });
          else if (event.type === 'turn-error') timeline.push({ kind: 'turn-error' });
        },
        autoCompaction: false,
        disableClaudeAiConnectors: true,
        ruleActivator: { matchScopedRules: () => [], activate: async () => null },
        discoveredProjectMcpServers: new Map(),
        initialAllowedProjectMcpServers: [],
        expectedMcpServerNames: { userLocal: new Set(), unavailable: false },
        agents: {},
        bashRules: { deny: [], ask: [], allow: [] },
        enabledTools: ['Bash'],
        queryFn: observing,
        ...(resume !== undefined ? { resume } : {}),
      });
      engines.push(engine);
      return engine;
    },
    async turn(engine: SdkEngine, id: string, text: string): Promise<void> {
      timeline.push({ kind: 'sent', turn: id });
      let settled = false;
      void engine.runTurn(id, text).then(() => (settled = true));
      await waitFor(`turn ${id} to end`, () => settled);
    },
    dispose(): void {
      for (const engine of engines.splice(0)) engine.dispose();
    },
  };
}

/** What happened between sending `turn` and sending the next one. */
function turnEntries(timeline: Entry[], turn: string): Entry[] {
  const from = timeline.findIndex((e) => e.kind === 'sent' && e.turn === turn);
  const until = timeline.findIndex((e, i) => i > from && e.kind === 'sent');
  return timeline.slice(from + 1, until === -1 ? undefined : until);
}

/** `turn` must have got its own answer, then that answer's own result, then `idle`. */
export function turnChecks(timeline: Entry[], turn: string, marker: string): Array<[ok: boolean, what: string]> {
  const own = turnEntries(timeline, turn);
  const idle = own.findIndex((e) => e.kind === 'idle');
  const answer = own.findIndex((e) => e.kind === 'answer' && e.turnId === turn && e.text === `ANSWER-${marker}`);
  const uuid = own.find((e) => e.kind === 'pushed')?.uuid;
  return [
    [answer !== -1 && answer < idle, `${turn}: the answer to ${marker} arrived before state: idle`],
    [
      uuid !== undefined &&
        answer !== -1 &&
        own.slice(answer + 1, idle).some((e) => e.kind === 'result' && e.messageUuid === uuid),
      `${turn}: the result naming its message arrived after the answer and before state: idle`,
    ],
    [own.filter((e) => e.kind === 'idle').length === 1, `${turn}: exactly one state: idle`],
    [!own.some((e) => e.kind === 'turn-error'), `${turn}: no turn-error`],
  ];
}

function checkTurn(timeline: Entry[], turn: string, marker: string): void {
  for (const [ok, what] of turnChecks(timeline, turn, marker)) check(ok, what);
}

/**
 * Whether a background task's own result arrived while `turn` was running,
 * that is, before its `state: idle`. In both orders here that is where it
 * falls, so without it the order under test never happened.
 */
export function hasTaskResult(timeline: Entry[], turn: string): boolean {
  const own = turnEntries(timeline, turn);
  const idle = own.findIndex((e) => e.kind === 'idle');
  return own
    .slice(0, idle === -1 ? undefined : idle)
    .some((e) => e.kind === 'result' && e.fromTask && e.messageUuid === undefined);
}

function requireTaskResult(timeline: Entry[], turn: string): void {
  if (!hasTaskResult(timeline, turn)) {
    throw new SetupError(`the CLI sent no result of its own for the background task during turn ${turn}`);
  }
}

async function runScenarios(): Promise<number> {
  const root = process.env[ROOT_ENV];
  const claude = process.env[CLAUDE_PATH_ENV];
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!root || !claude || !configDir) throw new SetupError('the child environment is incomplete');

  let taskSeconds = 0;
  let taskStarted = false;
  let taskNoticeRequests = 0;
  const stub = startStubAnthropicApi({
    replyDelayMs: (body) => {
      const { text } = lastUserMessage(body);
      if (!isTaskNotice(text)) return ANSWER_DELAY_MS;
      taskNoticeRequests += 1;
      return TASK_REPLY_DELAY_MS;
    },
    replyToolUse: (body) => {
      const { text, hasToolResult } = lastUserMessage(body);
      if (taskStarted || hasToolResult || !text.includes('SMOKE-START-TASK')) return undefined;
      taskStarted = true;
      return {
        name: 'Bash',
        input: { command: `sleep ${taskSeconds}`, run_in_background: true, description: 'harmless wait' },
      };
    },
    replyText: (body) => {
      const { text } = lastUserMessage(body);
      if (isTaskNotice(text)) return 'REPLY-TO-TASK';
      const marker = text.match(/SMOKE-PROMPT-[A-Z]+/g)?.at(-1);
      return marker === undefined ? undefined : `ANSWER-${marker}`;
    },
  });

  process.env.ANTHROPIC_BASE_URL = stub.baseUrl;
  process.env.ANTHROPIC_API_KEY = STUB_API_KEY;
  const cwd = path.join(root, 'cwd');
  seedIsolatedClaudeConfig(configDir, [cwd], { base: 'minimal' });
  if (process.env.ANTHROPIC_BASE_URL !== stub.baseUrl || process.env.ANTHROPIC_API_KEY !== STUB_API_KEY) {
    throw new SetupError('the CLI is not pointed at the stub');
  }
  const { ANTHROPIC_BASE_URL: _url, ANTHROPIC_API_KEY: _key, ...rest } = process.env;
  assertNoClaudeAuth(configDir, rest);

  const version = Bun.spawnSync([claude, '--version']).stdout.toString().match(/^\d+\.\d+\.\d+/)?.[0];
  console.log(`==> Claude Code ${version ?? '(version unreadable)'}`);

  const scenarios: ReturnType<typeof createScenario>[] = [];
  const startScenario = (seconds: number) => {
    taskSeconds = seconds;
    taskStarted = false;
    const scenario = createScenario(claude, cwd);
    scenarios.push(scenario);
    return scenario;
  };

  try {
    console.log('==> resume with a stopped background task');
    const resumed = startScenario(15);
    const first = resumed.engine();
    await resumed.turn(first, 't1', 'SMOKE-START-TASK');
    if (!taskStarted) throw new SetupError('the background task was not started');
    await Bun.sleep(1500);
    first.dispose();
    await Bun.sleep(4000);
    const second = resumed.engine(resumed.sessionId());
    await resumed.turn(second, 't2', 'SMOKE-PROMPT-SECOND');
    await resumed.turn(second, 't3', 'SMOKE-PROMPT-THIRD');
    await Bun.sleep(TASK_REPLY_DELAY_MS);
    requireTaskResult(resumed.timeline, 't2');
    checkTurn(resumed.timeline, 't2', 'SMOKE-PROMPT-SECOND');
    checkTurn(resumed.timeline, 't3', 'SMOKE-PROMPT-THIRD');
    resumed.dispose();

    console.log('==> a message sent while the reply to a finished task is being written');
    const live = startScenario(3);
    const engine = live.engine();
    const noticesBefore = taskNoticeRequests;
    await live.turn(engine, 't1', 'SMOKE-START-TASK');
    await waitFor('the CLI to start its reply to the finished task', () => taskNoticeRequests > noticesBefore);
    await live.turn(engine, 't2', 'SMOKE-PROMPT-SECOND');
    await live.turn(engine, 't3', 'SMOKE-PROMPT-THIRD');
    await Bun.sleep(TASK_REPLY_DELAY_MS);
    requireTaskResult(live.timeline, 't2');
    checkTurn(live.timeline, 't2', 'SMOKE-PROMPT-SECOND');
    checkTurn(live.timeline, 't3', 'SMOKE-PROMPT-THIRD');
  } finally {
    for (const scenario of scenarios) scenario.dispose();
    await stub.stop();
  }

  console.log(failures === 0 ? '==> PASS' : `==> FAIL (${failures} checks)`);
  return failures === 0 ? 0 : 1;
}

/** Re-run this script with only the environment the CLI may see. */
async function runInIsolation(): Promise<number> {
  const claude = Bun.which('claude');
  if (!claude) throw new SetupError('no `claude` on PATH');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-background-result-')));
  const dirs = { home: 'home', cwd: 'cwd', config: 'claude-config', tmp: 'tmp' };
  for (const dir of Object.values(dirs)) mkdirSync(path.join(root, dir));

  const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), CHILD_FLAG], {
    cwd: path.join(root, dirs.cwd),
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: process.env.NODE_ENV ?? '',
      HOME: path.join(root, dirs.home),
      CLAUDE_CONFIG_DIR: path.join(root, dirs.config),
      TMPDIR: path.join(root, dirs.tmp),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      [CLAUDE_PATH_ENV]: claude,
      [ROOT_ENV]: root,
    },
    stdout: 'inherit',
    // The engine's own diagnostics can carry paths.
    stderr: 'ignore',
    timeout: CHILD_TIMEOUT_MS,
  });
  const exitCode = await child.exited;
  return exitCode === 0 || exitCode === 1 ? exitCode : 2;
}

async function main(): Promise<number> {
  return process.argv.includes(CHILD_FLAG) ? runScenarios() : runInIsolation();
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      // Only this script's own messages are printed: another error's can carry a path.
      const why = err instanceof SetupError ? err.message : err instanceof Error ? err.name : 'unknown error';
      console.log(`==> could not run: ${why}`);
      process.exit(2);
    },
  );
}
