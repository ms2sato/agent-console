#!/usr/bin/env bun
/**
 * Measures how the REAL `claude` CLI behaves around its trust dialog, which
 * asks about a folder or about a repository (Issue #2444), through the server's
 * own path: `SessionManager` spawns the built-in agent in a real PTY, the
 * production `ActivityDetector` reads its output, and input goes through
 * `writeWorkerInput`. The model is a stub on
 * loopback (`stub-anthropic-api.ts`), so nothing is billed.
 *
 * Invocation: bun scripts/smoke/probe-claude-folder-trust.ts
 *
 * Isolation: `HOME`, every `CLAUDE_CONFIG_DIR` and `AGENT_CONSOLE_HOME` are
 * scratch directories under the temp directory, credential variables and the
 * SSH agent are removed, and git may neither use SSH nor the system config.
 * Host-wide managed settings (`/etc/claude-code`) still apply to the CLI and
 * cannot be turned off.
 *
 * Each assertion states a measured behaviour, so a CLI upgrade that changes one
 * turns the run red. Every "dialog / no record / process gone" observation has
 * a control in the same run that shows the opposite through the same check.
 *
 * Exit: 0 all as recorded, 1 a behaviour differs, 2 the probe could not run.
 */
import './_env.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS } from './isolated-claude-config.js';
import { startStubAnthropicApi } from './stub-anthropic-api.js';
import { STARTUP_QUESTION_PATTERNS } from '../../packages/server/src/services/agents/claude-code.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

const STUB_API_KEY = 'sk-ant-stub-not-a-key';
const SLOW_TURN = 'MEASURE-SLOW-TURN';
const ASK_TURN = 'MEASURE-ASKING-LINE';
/** A line the built-in agent's asking patterns match. */
const ASK_LINE = 'Do you want to proceed?';
const DOWN = '\x1b[B';
const ESC = '\x1b';
const ENTER = '\r';
/** Keys sent as soon as the dialog is drawn can be lost. */
const INPUT_SETTLE_MS = 1500;

class ProbeSetupError extends Error {}

/** Screen text with escape sequences and all whitespace removed (the TUI positions words with cursor moves). */
export function squash(output: string): string {
  // eslint-disable-next-line no-control-regex
  return output.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, '').replace(/\s+/g, '');
}

export type TrustDialog = 'folder' | 'repository';

/** The product's list of the options that answer yes. The last word of each names what the dialog asks about. */
const TRUST_OPTIONS = STARTUP_QUESTION_PATTERNS.map((option) => ({
  dialog: option.split(' ').at(-1) as TrustDialog,
  squashed: option.replace(/\s+/g, ''),
}));

/** The trust dialog drawn last in `squashed` output, with where its yes option starts. */
export function lastTrustDialog(squashed: string): { dialog: TrustDialog; at: number } | null {
  let last: { dialog: TrustDialog; at: number } | null = null;
  for (const option of TRUST_OPTIONS) {
    const at = squashed.lastIndexOf(option.squashed);
    if (at >= 0 && (!last || at > last.at)) last = { dialog: option.dialog, at };
  }
  return last;
}

/**
 * The first line of what was drawn after the last command typed into the shell,
 * as readable text: what an error names when the screen is not one the probe
 * knows. A dialog is drawn under a horizontal rule, so the line after the first
 * rule is preferred over a notice the CLI printed before it.
 */
export function firstScreenLine(output: string): string {
  /* eslint-disable no-control-regex */
  const lines = output
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b\[\d*[CG]/g, ' ')
    .replace(/\x1b\[[\d;]*[HfBE]/g, '\n')
    .replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .split(/[\r\n]+/);
  /* eslint-enable no-control-regex */
  const typed = lines.reduce((found, line, index) => (/claude\s+--(session-id|resume)/.test(line) ? index : found), -1);
  const drawn = lines.slice(typed + 1).map((line) => line.replace(/\s+/g, ' ').trim());
  const rule = drawn.findIndex((line) => /^\u2500+$/.test(line));
  return drawn.slice(rule + 1).find((line) => line !== '') ?? '';
}

export type StartupScreen = `${TrustDialog}-dialog` | 'unknown-dialog' | 'ready' | 'neither';

/** What the CLI shows after the last command typed into the shell. */
export function startupScreen(output: string): StartupScreen {
  const text = squash(output);
  const start = Math.max(text.lastIndexOf('claude--session-id'), text.lastIndexOf('claude--resume'));
  if (start < 0) return 'neither';
  const after = text.slice(start);
  if (after.includes('ClaudeCodev')) return 'ready';
  const trust = lastTrustDialog(after);
  if (trust) return `${trust.dialog}-dialog`;
  // The footer is drawn after the options, so a known dialog is not mistaken for an unknown one half-way.
  return after.includes('entertoconfirm') ? 'unknown-dialog' : 'neither';
}

interface SessionFiles {
  /** `<pid>.json` records, by field. */
  records: Array<Record<string, unknown>>;
  /** Process ids that wrote any file in the directory. */
  pids: number[];
  names: string[];
}

function sessionFiles(configDir: string): SessionFiles {
  const dir = path.join(configDir, 'sessions');
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const records: Array<Record<string, unknown>> = [];
  for (const name of names.filter((n) => /^\d+\.json$/.test(n))) {
    try {
      records.push(JSON.parse(readFileSync(path.join(dir, name), 'utf-8')) as Record<string, unknown>);
    } catch {
      // Being written or removed: the next poll reads it.
    }
  }
  const pids = [...new Set(names.map((n) => Number.parseInt(n, 10)).filter((n) => Number.isInteger(n)))];
  return { records, pids, names };
}

/** By name, so a record that is empty or half written still counts as being there. */
const hasRecordFile = (configDir: string): boolean => sessionFiles(configDir).names.some((n) => /^\d+\.json$/.test(n));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(what: string, read: () => T | Promise<T>, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new ProbeSetupError(`timed out waiting for ${what}`);
    await delay(50);
  }
}

let failures = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${what}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`);
}
const observe = (what: string, value: unknown) => console.log(`  OBSERVED: ${what} -- ${JSON.stringify(value)}`);

function writeClaudeConfig(configDir: string, trusted: readonly string[]): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = path.join(configDir, '.claude.json');
  const current = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>) : {};
  writeFileSync(
    file,
    JSON.stringify({
      ...current,
      hasCompletedOnboarding: true,
      theme: 'dark',
      projects: Object.fromEntries(trusted.map((dir) => [dir, { hasTrustDialogAccepted: true }])),
    }),
    { mode: 0o600 },
  );
}

/**
 * Accept the stub's made-up key, so the CLI does not ask about it. Written after
 * `assertNoClaudeAuth`, which takes any field with "ApiKey" in its name for a credential.
 */
function approveStubKey(configDir: string): void {
  const file = path.join(configDir, '.claude.json');
  const config = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
  config.customApiKeyResponses = { approved: [STUB_API_KEY.slice(-20)], rejected: [] };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
}

/** The folders the CLI recorded as trusted. */
function trustedKeys(configDir: string): string[] {
  const config = JSON.parse(readFileSync(path.join(configDir, '.claude.json'), 'utf-8')) as {
    projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
  };
  return Object.entries(config.projects ?? {})
    .filter(([, project]) => project.hasTrustDialogAccepted)
    .map(([key]) => key);
}

async function main(): Promise<number> {
  const claude = Bun.which('claude');
  if (!claude) {
    console.error('cannot run: no `claude` on PATH');
    return 2;
  }
  const claudeBinary = realpathSync(claude);

  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-folder-trust-')));
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  for (const dir of [home, binDir, path.join(root, 'ac-home')]) mkdirSync(dir, { recursive: true });
  symlinkSync(claudeBinary, path.join(binDir, 'claude'));

  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CLAUDE') || (CLAUDE_AUTH_ENV_VARS as readonly string[]).includes(name)) delete process.env[name];
  }
  for (const name of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[name];
  Object.assign(process.env, {
    HOME: home,
    AGENT_CONSOLE_HOME: path.join(root, 'ac-home'),
    PATH: `${binDir}:${process.env.PATH}`,
    GIT_SSH_COMMAND: 'false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LOG_LEVEL: 'error',
  });
  // `CLAUDE_CODE_*` is removed from a PTY's environment, so it is set by the login shell.
  writeFileSync(
    path.join(home, '.profile'),
    `export PATH='${binDir}':"$PATH"\nexport CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexport DISABLE_AUTOUPDATER=1\n`,
  );

  const stub = startStubAnthropicApi({
    replyDelayMs: (body) => (body.includes(SLOW_TURN) ? 6000 : 0),
    replyText: (body) => (body.includes(ASK_TURN) ? ASK_LINE : undefined),
  });
  let context: AppContext | undefined;
  let shutdown: ((c: AppContext) => Promise<void>) | undefined;
  const sessionIds: string[] = [];
  try {
    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    const { SingleUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { readLiveConversation } = await import('../../packages/server/src/services/claude-live-session.js');
    const { WORKER_READY_CAP_MS, WORKER_READY_MIN_OUTPUT_BYTES } = await import('../../packages/server/src/services/session-manager.js');
    const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');
    shutdown = shutdownAppContext;

    const version = Bun.spawnSync([claudeBinary, '--version']).stdout.toString().trim();
    observe('CLI', `${version} (${claudeBinary})`);

    const ctx = await createTestContext({
      userMode: await SingleUserMode.create(bunPtyProvider, new SqliteUserRepository(await createDatabaseForTest())),
    });
    context = ctx;
    const me = os.userInfo();
    const user = await ctx.userRepository.upsertByOsUid(me.uid, me.username, home);
    ctx.userMode.authenticate = () => user;

    const states: Array<{ sessionId: string; at: number; state: string }> = [];
    ctx.sessionManager.setGlobalActivityCallback((sessionId, _workerId, state) => {
      states.push({ sessionId, at: Date.now(), state });
    });

    let cell = 0;
    /** A new config directory, checked to carry no credential, that trusts `trusted`. */
    const newConfig = (trusted: readonly string[]): string => {
      const configDir = path.join(root, `config-${(cell += 1)}`);
      writeClaudeConfig(configDir, trusted);
      const { ANTHROPIC_API_KEY: _key, ANTHROPIC_BASE_URL: _url, ...env } = process.env;
      assertNoClaudeAuth(configDir, env);
      approveStubKey(configDir);
      return configDir;
    };

    /** Point the next spawn at this config directory and the stub, with `pwd` as the shell's idea of the folder. */
    const useConfig = (configDir: string, pwd: string) => {
      Object.assign(process.env, {
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: stub.baseUrl,
        ANTHROPIC_API_KEY: STUB_API_KEY,
        PWD: pwd,
      });
    };

    const open = async (folder: string, configDir: string) => {
      useConfig(configDir, folder);
      const spawnedAt = Date.now();
      const session = await ctx.sessionManager.createSession(
        { type: 'quick', locationPath: folder, agentId: 'claude-code-builtin' },
        { createdBy: user.id },
      );
      sessionIds.push(session.id);
      const workerId = session.workers.find((w) => w.type === 'agent')?.id;
      if (!workerId) throw new ProbeSetupError('the session has no agent worker');

      // The buffer of the current incarnation only: after a restart, the stored history
      // can still show the previous CLI's screen.
      const output = () => worker().outputBuffer;
      const worker = () => {
        const found = ctx.sessionManager.getWorker(session.id, workerId);
        if (found?.type !== 'agent') throw new ProbeSetupError('the agent worker is gone');
        return found;
      };
      /** The first screen; a dialog is given time to take input before it is returned. */
      const screen = async () => {
        const shown = await waitFor(`the CLI's first screen in ${folder}`, async () => {
          const found = startupScreen(output());
          return found === 'neither' ? undefined : found;
        }).catch(async (err: unknown) => {
          throw new ProbeSetupError(`${String(err)}; first line seen: "${firstScreenLine(output())}": ${squash(output()).slice(-600)}`);
        });
        if (shown === 'unknown-dialog') {
          throw new ProbeSetupError(`the CLI shows a dialog this probe does not know in ${folder}; first line seen: "${firstScreenLine(output())}"`);
        }
        if (shown !== 'ready') await delay(INPUT_SETTLE_MS);
        return shown;
      };
      const type = async (text: string) => {
        ctx.sessionManager.writeWorkerInput(session.id, workerId, text);
        await delay(700);
        ctx.sessionManager.writeWorkerInput(session.id, workerId, ENTER);
      };
      const press = async (...keys: string[]) => {
        for (const key of keys) {
          ctx.sessionManager.writeWorkerInput(session.id, workerId, key);
          await delay(500);
        }
      };
      const statesSince = (since: number) =>
        states.filter((s) => s.sessionId === session.id && s.at >= since).map((s) => ({ ms: s.at - since, state: s.state }));
      const readLive = async () => {
        const pty = worker().pty;
        if (!pty) throw new ProbeSetupError('the worker has no PTY');
        return readLiveConversation({ username: me.username, ptyPid: pty.pid, cwd: folder, configDir, timeoutMs: 20_000 });
      };
      const record = () => sessionFiles(configDir).records[0];
      const exitCli = async () => {
        await type('/exit');
        // The record goes first; the CLI can still write its config until its process, and with it the terminal, ends.
        await waitFor('the CLI to exit', () => !hasRecordFile(configDir) && worker().pty === null);
      };
      const resume = async () => {
        useConfig(configDir, folder);
        await ctx.sessionManager.restartAgentWorker(session.id, workerId, 'continue');
      };
      const close = async () => {
        await ctx.sessionManager.deleteSession(session.id);
      };
      return { session, workerId, spawnedAt, output, worker, screen, type, press, statesSince, readLive, record, exitCli, resume, close };
    };

    const folder = (...parts: string[]) => {
      const dir = path.join(root, 'folders', ...parts);
      mkdirSync(dir, { recursive: true });
      return dir;
    };

    // -----------------------------------------------------------------------
    console.log('\n== M1 / M2 / M4: --resume of a real conversation, trusted then untrusted');
    const resumeDir = folder('resume');
    const resumeConfig = newConfig([resumeDir]);
    const cli = await open(resumeDir, resumeConfig);
    check((await cli.screen()) === 'ready', 'control: a trusted folder starts without the dialog');
    await waitFor('the first record', () => cli.record());
    observe('M2 control: ms from spawn to the record, trusted folder', Date.now() - cli.spawnedAt);
    // The record is written first without a status.
    const firstRecord = await waitFor('a status in the record', () => (cli.record()?.status ? cli.record() : undefined));
    check(firstRecord.status === 'idle', 'M1 control: the trusted folder has a record with status idle', {
      status: firstRecord.status,
      waitingFor: firstRecord.waitingFor,
    });

    await delay(3000);
    const turnStarted = Date.now();
    const requestsBefore = stub.requests.length;
    await cli.type(SLOW_TURN);
    await waitFor('the turn to reach the stub', () => stub.requests.slice(requestsBefore).some((r) => r.body.includes(SLOW_TURN)));
    await delay(12_000);
    observe('detector state changes during a turn the model answers after 6 s', cli.statesSince(turnStarted));
    await cli.exitCli();
    let resumedAt = Date.now();
    await cli.resume();
    check((await cli.screen()) === 'ready', 'M1 control: --resume in the trusted folder shows no dialog');
    check(squash(cli.output()).includes('claude--resume'), 'M1: the command typed was `claude --resume`');
    const trustedRecord = await waitFor('the record of the resumed CLI', () => (cli.record()?.status ? cli.record() : undefined));
    check(trustedRecord.status === 'idle', 'M1 control: --resume in the trusted folder writes a record', trustedRecord.status);
    await waitFor('the CLI to settle', () => Date.now() - resumedAt > 5000);
    observe('M2 control: detector states, trusted --resume', cli.statesSince(resumedAt));
    check((await cli.readLive()).kind === 'live', 'M1 control: the production reader reads the trusted CLI as live');
    const trustedReadyAt = Date.now();
    await ctx.sessionManager.waitForWorkerReady(cli.session.id, cli.workerId);
    check(Date.now() - trustedReadyAt < WORKER_READY_CAP_MS / 2, 'M4 control: in the trusted folder waitForWorkerReady resolves well before its cap', {
      ms: Date.now() - trustedReadyAt,
      outputBytes: cli.worker().postInjectionOutputBytes,
    });
    await cli.exitCli();

    writeClaudeConfig(resumeConfig, []);
    resumedAt = Date.now();
    await cli.resume();
    check((await cli.screen()) === 'folder-dialog', 'M1: --resume in an untrusted folder shows the folder dialog');
    let sawRecord = false;
    for (let i = 0; i < 50; i += 1) {
      sawRecord ||= hasRecordFile(resumeConfig);
      await delay(200);
    }
    check(!sawRecord, 'M1: no <pid>.json exists while the dialog is shown (polled for 10 s)');
    const duringDialog = sessionFiles(resumeConfig);
    check(duringDialog.names.some((n) => n.endsWith('.key')), 'M1: a <pid>.<hash>.key file does exist', duringDialog.names.map((n) => n.replace(/\.[0-9a-f]{64}\./, '.<hash>.')));
    check((await cli.readLive()).kind === 'none', 'M1: the production reader answers none during the dialog');
    const dialogStates = cli.statesSince(resumedAt).map((s) => s.state);
    check(
      dialogStates.includes('asking') && ctx.sessionManager.getWorkerActivityState(cli.session.id, cli.workerId) === 'asking',
      'M4: the detector reports asking while the dialog is shown',
      dialogStates,
    );
    const readyAt = Date.now();
    await ctx.sessionManager.waitForWorkerReady(cli.session.id, cli.workerId);
    const readyMs = Date.now() - readyAt;
    check(
      readyMs < WORKER_READY_CAP_MS / 2 && startupScreen(cli.output()) === 'folder-dialog',
      'M4: waitForWorkerReady resolves well before its cap, with the dialog still shown',
      { ms: readyMs, outputBytes: cli.worker().postInjectionOutputBytes, floor: WORKER_READY_MIN_OUTPUT_BYTES },
    );

    await cli.press(DOWN);
    const answeredAt = Date.now();
    ctx.sessionManager.writeWorkerInput(cli.session.id, cli.workerId, ENTER);
    const timeline: Array<{ ms: number; status: unknown; waitingFor: unknown }> = [];
    while (Date.now() - answeredAt < 8000) {
      const found = cli.record();
      const last = timeline.at(-1);
      const now = found && { status: found.status ?? null, waitingFor: found.waitingFor ?? null };
      if (now && (!last || last.status !== now.status || last.waitingFor !== now.waitingFor)) {
        timeline.push({ ms: Date.now() - answeredAt, ...now });
      }
      await delay(10);
    }
    observe('M2: the record from the Enter that answers yes (ms, status, waitingFor), each change', timeline);
    check(timeline.at(-1)?.status === 'idle', 'M2: the record ends at status idle', timeline.at(-1));
    const sequence = cli.statesSince(resumedAt);
    observe('M2: detector states from spawn (ms, state)', sequence);
    const sinceAnswer = cli.statesSince(answeredAt);
    check(
      sinceAnswer.length > 0 && sinceAnswer.every((s) => s.state === 'idle'),
      'M2: the detector reports idle from the Enter that answers yes, never asking again',
      sinceAnswer,
    );
    check((await cli.screen()) === 'ready', 'M2: the CLI starts after the answer');
    check(squash(cli.output()).split(SLOW_TURN).length > 1, 'M2: the earlier conversation is on screen');
    check(trustedKeys(resumeConfig).includes(resumeDir), 'M2: the CLI itself recorded the trust', trustedKeys(resumeConfig));

    // The detector reports asking for a matching line the running CLI prints, so asking is not special to the dialog.
    // Asked last: a resume would draw this line again from the conversation.
    const askedAt = Date.now();
    await cli.type(ASK_TURN);
    const askShown = await waitFor('the line on screen', () => squash(cli.output()).includes(squash(ASK_LINE))).catch(() => false);
    await delay(2000);
    const askStates = cli.statesSince(askedAt).map((s) => s.state);
    check(
      askShown && askStates.includes('asking'),
      "M4 control: the worker's detector reports asking for a matching line the CLI prints",
      { shown: askShown, states: askStates },
    );
    await cli.close();

    // -----------------------------------------------------------------------
    console.log('\n== M3: trust on an ancestor');
    const makeWorktree = async (cellName: string): Promise<{ main: string; tree: string }> => {
      const repo = await createScratchGitRepo({ parentDir: folder(cellName, 'repo'), name: 'main-' });
      const tree = path.join(folder(cellName, 'gp', 'p'), 'child');
      const added = Bun.spawnSync(['git', '-C', repo.dir, 'worktree', 'add', tree, '-b', 'probe'], { env: repo.env });
      if (added.exitCode !== 0) throw new ProbeSetupError(`git worktree add: ${added.stderr.toString()}`);
      return { main: realpathSync(repo.dir), tree };
    };
    /** Start fresh in `dir` with `trusted` recorded, report the first screen, and close. */
    const firstScreen = async (dir: string, trusted: string[]) => {
      const configDir = newConfig(trusted);
      const opened = await open(dir, configDir);
      const shown = await opened.screen();
      await opened.close();
      return shown;
    };
    for (const kind of ['plain', 'worktree'] as const) {
      for (const trustAt of ['self', 'parent', 'grandparent', 'none'] as const) {
        const cellName = `m3-${kind}-${trustAt}`;
        const child = kind === 'plain' ? folder(cellName, 'gp', 'p', 'child') : (await makeWorktree(cellName)).tree;
        const trusted = { self: [child], parent: [path.dirname(child)], grandparent: [path.dirname(path.dirname(child))], none: [] }[trustAt];
        // An ancestor of a worktree does not count: what counts is the worktree or its main repository.
        const dialog = kind === 'plain' ? 'folder-dialog' : 'repository-dialog';
        const expected = trustAt === 'none' || (kind === 'worktree' && trustAt !== 'self') ? dialog : 'ready';
        const shown = await firstScreen(child, trusted);
        check(shown === expected, `M3: ${kind}, trust on ${trustAt}: ${expected === 'ready' ? 'no dialog' : expected}`, shown);
      }
    }
    const repository = await createScratchGitRepo({ parentDir: folder('m3-repository-none', 'repo'), name: 'main-' });
    const repositoryShown = await firstScreen(realpathSync(repository.dir), []);
    check(repositoryShown === 'folder-dialog', 'M3: git repository that is not a worktree, trust on none: folder-dialog', repositoryShown);
    const mainParent = await makeWorktree('m3-worktree-main-parent');
    const mainParentShown = await firstScreen(mainParent.tree, [path.dirname(mainParent.main)]);
    check(mainParentShown === 'repository-dialog', 'M3: worktree outside the main repository, trust on the main repository\'s parent: repository-dialog', mainParentShown);
    const mainTrusted = await makeWorktree('m3-worktree-main');
    const mainShown = await firstScreen(mainTrusted.tree, [mainTrusted.main]);
    check(mainShown === 'ready', 'M3: worktree outside the main repository, trust on the main repository: no dialog', mainShown);

    for (const kind of ['plain', 'worktree'] as const) {
      const made = kind === 'plain' ? undefined : await makeWorktree('m3-written-worktree');
      const child = made?.tree ?? folder('m3-written-plain', 'child');
      const configDir = newConfig([]);
      const opened = await open(child, configDir);
      const dialog = made ? 'repository-dialog' : 'folder-dialog';
      check((await opened.screen()) === dialog, `M3: untrusted ${kind} shows the ${dialog} before the answer`);
      await opened.press(DOWN, ENTER);
      await waitFor('the record after answering yes', () => opened.record());
      const keys = trustedKeys(configDir);
      const expected = made ? made.main : child;
      check(
        keys.length === 1 && keys[0] === expected,
        `M3: answering yes in a ${kind} records trust for ${made ? 'the MAIN repository, not the worktree' : 'the folder itself'}`,
        keys,
      );
      await opened.close();
    }

    // -----------------------------------------------------------------------
    console.log('\n== M5: trust recorded for a symlinked path');
    for (const trustOn of ['link', 'physical', 'none'] as const) {
      for (const startVia of ['link', 'physical'] as const) {
        const base = folder(`m5-${trustOn}-${startVia}`);
        const real = folder(`m5-${trustOn}-${startVia}`, 'real');
        const link = path.join(base, 'link');
        symlinkSync(real, link);
        const start = startVia === 'link' ? link : real;
        const configDir = newConfig(trustOn === 'none' ? [] : [trustOn === 'link' ? link : real]);
        const opened = await open(start, configDir);
        const shown = await opened.screen();
        const promptShowsLink = squash(opened.output()).includes(`${link}$`);
        check(promptShowsLink === (startVia === 'link'), `M5: the shell's own path is the ${startVia} one`);
        const expected = trustOn === 'physical' ? 'ready' : 'folder-dialog';
        check(shown === expected, `M5: trust on the ${trustOn} path, started via the ${startVia} path: ${expected === 'ready' ? 'no dialog' : expected}`, shown);
        await opened.close();
      }
    }

    // -----------------------------------------------------------------------
    console.log('\n== M6: answering no');
    for (const answer of ['Enter on the default "No, exit"', 'Esc'] as const) {
      const dir = folder(`m6-${answer === 'Esc' ? 'esc' : 'enter'}`);
      const configDir = newConfig([]);
      const opened = await open(dir, configDir);
      check((await opened.screen()) === 'folder-dialog', `M6 (${answer}): the dialog is shown`);
      const cliPid = await waitFor('the CLI to identify itself', () => sessionFiles(configDir).pids[0]);
      const ptyPid = opened.worker().pty?.pid;
      check(alive(cliPid) && ptyPid !== undefined && cliPid !== ptyPid, `M6 (${answer}): control: the CLI process is alive before the answer`);
      check(ptyPid !== undefined && alive(ptyPid), `M6 (${answer}): control: the worker has a PTY before the answer`);
      await opened.press(answer === 'Esc' ? ESC : ENTER);
      await delay(5000);
      check(!alive(cliPid), `M6 (${answer}): the CLI exits`);
      // The agent command ends its shell when the CLI exits.
      check(
        opened.worker().pty === null && ptyPid !== undefined && !alive(ptyPid),
        `M6 (${answer}): the terminal ends with the CLI`,
      );
      check(!hasRecordFile(configDir), `M6 (${answer}): no <pid>.json exists`);
      observe(`M6 (${answer}): files left in sessions/`, sessionFiles(configDir).names.length);
      check(trustedKeys(configDir).length === 0, `M6 (${answer}): no trust is recorded`);
      observe(`M6 (${answer}): detector state afterwards`, ctx.sessionManager.getWorkerActivityState(opened.session.id, opened.workerId));
      await opened.close();
    }

    console.log(`\n${failures === 0 ? 'OK' : `${failures} FAILED`}`);
    return failures === 0 ? 0 : 1;
  } catch (err) {
    console.error(`cannot run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return 2;
  } finally {
    if (context) {
      for (const id of sessionIds) await context.sessionManager.deleteSession(id).catch(() => {});
      await shutdown?.(context).catch((err: unknown) => console.error('shutdown failed', err));
    }
    await stub.stop();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err);
      process.exit(2);
    },
  );
}
