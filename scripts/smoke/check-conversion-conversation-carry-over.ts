#!/usr/bin/env bun
/**
 * Real-host smoke for carrying a conversation over to the shared account when a
 * personal session is converted: the REAL `claude` CLI, running as the previous
 * owner in a real elevated PTY, takes a turn, `/clear`, and one more turn; the
 * session is converted through the real `/api` route; the shared account's CLI
 * then resumes, and what it sends to the model is read off the request body.
 * The model is a stub server on loopback (`stub-anthropic-api.ts`), so nothing
 * is billed and no login or credential is involved.
 *
 * Invocation (as the server's service user):
 *   bun scripts/smoke/check-conversion-conversation-carry-over.ts <account-A> <account-B>
 * Without arguments it skips.
 *
 * Built for the verification container, which carries the CLI in
 * `/opt/claude-cli` (the pin in docker/claude-sha256.txt). NOT for a host where
 * either account uses Claude Code: it writes `~/.claude` and `~/.claude.json`,
 * and appends a block to each account's `~/.profile` (restored at the end) that
 * points the CLI at the stub. It therefore refuses to run (exit 2) unless the
 * image declares both accounts disposable in `FIXTURE_ACCOUNTS_FILE`, and when
 * either account already has `~/.claude`, `~/.claude.json` or one of the
 * `~/claude-alt-*` directories it uses.
 *
 * What is asserted:
 *   - BEFORE: the previous owner's requests carry the first turn, and the turn
 *     after `/clear` does not carry it; the shared account cannot resume the
 *     conversation.
 *   - The record the CLI writes about its running process
 *     (`~/.claude/sessions/<pid>.json`, in a 0700 directory) is read by the
 *     production reader, as the previous owner, through real elevation, and
 *     names the post-`/clear` conversation, not the id the server assigned.
 *   - AFTER: the shared account's request that delivers the completion notice
 *     carries the post-`/clear` turn and not the earlier one; so does its next
 *     turn. The copy is the shared account's own file (owner, mode, link
 *     count), no staging is left, and the previous owner's file is still there.
 *   - An embedded `claude-sdk` worker: its next turn after conversion carries
 *     the turn taken before it, and its subprocess runs as account A before and
 *     account B after. How the completion notice reaches it on resume is
 *     OBSERVED and printed, not asserted.
 *   - A conversation switched (`/clear`) between the first read of the running
 *     CLI's record and the pause: the conversion is refused and the session is
 *     not paused. The slow step is added by the smoke, around the check that
 *     runs between the two reads.
 *   - A copy whose elevation wrappers alone are killed: whether its process
 *     groups survive is OBSERVED; that `copy-ended` is written only once a group
 *     is gone, and that nothing is left running or installed, is asserted. The
 *     time naming the group takes is printed, as is that of one re-read of a
 *     live record.
 *   - Claude config directories other than `~/.claude`: one conversion with the
 *     shared account's `CLAUDE_CONFIG_DIR` set by its login profile, and one
 *     with it set by the repository's environment variables (a literal `$HOME`
 *     path, so it expands to each account's own home). In both, the resumed
 *     worker sends the carried turn.
 *
 * Recorded proxies (none is inside the carry-over chain under test):
 *   1. The model: a stub API. Substituted: what answers. Production-real: the
 *      CLI binary, its transcripts, its records and its `--resume`.
 *   2. Onboarding, API-key approval and folder trust are written into each
 *      account's `~/.claude.json` beforehand instead of being clicked through.
 *   3. `ctx.userMode.authenticate` returns the previous owner (the seam
 *      `authMiddleware` already calls); the real router, authorization and
 *      conversion service run unchanged.
 *
 * Exit codes: 0 all assertions passed (or skipped), 1 an assertion failed,
 * 2 bad usage / could not run.
 */

import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { rm, stat as statFile } from 'node:fs/promises';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import { waitForStableOwner } from './check-shared-account-binding.js';
import {
  SHARED_GROUP,
  UsageError,
  buildSafeDirectoryTargets,
  buildSafeDirectoryUnsetCommand,
  findSafeDirectoryResidue,
  interpretGitConfigGetAll,
  isMemberOfGroup,
  parseArgs,
  shellQuote,
} from './check-session-ownership-conversion.js';
import { startStubAnthropicApi, type StubAnthropicApi } from './stub-anthropic-api.js';
import type { FileSink } from 'bun';
import type { AppContext } from '../../packages/server/src/app-context.js';
import type { SpawnAsUserResult } from '../../packages/server/src/services/privilege-elevation.js';
import type { CopyRecord, ManifestEntry } from '../../packages/server/src/services/conversion-manifest.js';

const USAGE =
  'usage: bun scripts/smoke/check-conversion-conversation-carry-over.ts <account-A-username> <account-B-username>';

const CLI_DIR = '/opt/claude-cli';
const STUB_API_KEY = 'sk-ant-stub-not-a-key';
/** Everything under an account's home that Claude Code writes in this run. */
const CLAUDE_STATE = ['.claude', '.claude.json', 'claude-alt-profile', 'claude-alt-repo'];
/** What the resume digest is tagged with when it is written to a worker. */
const DIGEST_TAG = '[internal:paused-digest]';
/** How the digest names the entry the conversion queued: the completion message's. */
const COMPLETION_ENTRY = 'from=session-conversion';

// ---------------------------------------------------------------------------
// Pure helpers (exported for scripts/smoke/__tests__/check-conversion-conversation-carry-over.test.ts)
// ---------------------------------------------------------------------------

/** `~/.claude.json` for an account that has onboarded, approved the stub key and trusts `folders`. */
export function buildClaudeConfig(apiKey: string, folders: readonly string[]): string {
  return JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'dark',
    customApiKeyResponses: { approved: [apiKey.slice(-20)], rejected: [] },
    projects: Object.fromEntries(folders.map((folder) => [folder, { hasTrustDialogAccepted: true }])),
  });
}

/** The block appended to an account's `~/.profile`: which `claude`, and which API it talks to. */
export function buildProfileBlock(stubUrl: string, apiKey: string, cliDir: string): string {
  return [
    '',
    '# conversion carry-over smoke',
    `export PATH=${shellQuote(cliDir)}:"$PATH"`,
    `export ANTHROPIC_BASE_URL=${shellQuote(stubUrl)}`,
    `export ANTHROPIC_API_KEY=${shellQuote(apiKey)}`,
    'export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
    'export DISABLE_AUTOUPDATER=1',
    '',
  ].join('\n');
}

/**
 * Among the Messages requests (not token counts or anything else the CLI
 * calls), the ones whose body has every marker of `wanted`, and whether any
 * also has one of `forbidden`. A request is what the CLI sent in one piece, so
 * its history is in the same body as the new turn.
 */
export function findTurnRequest(
  requests: ReadonlyArray<{ path: string; body: string }>,
  wanted: readonly string[],
  forbidden: readonly string[],
): { found: false } | { found: true; leaked: string[] } {
  const matching = requests.filter(
    (r) => r.path.endsWith('/v1/messages') && wanted.every((marker) => r.body.includes(marker)),
  );
  if (matching.length === 0) return { found: false };
  return { found: true, leaked: forbidden.filter((marker) => matching.some((r) => r.body.includes(marker))) };
}

/**
 * The first Messages request whose body has `selector`, judged on its own:
 * which of `required` it lacks and which of `forbidden` it carries. A later
 * request that has the history does not make up for the first one.
 */
export function checkFirstRequest(
  requests: ReadonlyArray<{ path: string; body: string }>,
  selector: string,
  required: readonly string[],
  forbidden: readonly string[],
): { found: false } | { found: true; missing: string[]; leaked: string[] } {
  const first = requests.find((r) => r.path.endsWith('/v1/messages') && r.body.includes(selector));
  if (first === undefined) return { found: false };
  return {
    found: true,
    missing: required.filter((marker) => !first.body.includes(marker)),
    leaked: forbidden.filter((marker) => first.body.includes(marker)),
  };
}

/** Written by the verification image: the accounts that exist only to be written to. */
export const FIXTURE_ACCOUNTS_FILE = '/etc/agent-console-verification-accounts';

/** Why this run may not write into these accounts' homes, or null when it may. */
export function fixtureRefusal(
  file: { uid: number; mode: number; text: string } | null,
  accounts: readonly string[],
): string | null {
  if (file === null) return `there is no ${FIXTURE_ACCOUNTS_FILE} (this smoke runs in the verification container)`;
  if (file.uid !== 0 || (file.mode & 0o022) !== 0) return `${FIXTURE_ACCOUNTS_FILE} is not a file only root can write`;
  const listed = new Set(file.text.split('\n').map((line) => line.trim()));
  const other = accounts.find((account) => !listed.has(account));
  return other === undefined ? null : `'${other}' is not a disposable account of this environment`;
}

/**
 * What teardown waits for. After `close()` nothing new starts, and it resolves
 * once everything already started has settled, so that a restore is not
 * overtaken by a write that was still under way.
 */
export function createTeardownGate(): {
  run: <T>(step: () => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
  isClosed: () => boolean;
} {
  const inFlight = new Set<Promise<unknown>>();
  let closed = false;
  return {
    run<T>(step: () => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('the smoke is being torn down'));
      const running = step();
      inFlight.add(running);
      const done = () => void inFlight.delete(running);
      running.then(done, done);
      return running;
    },
    async close() {
      closed = true;
      await Promise.allSettled([...inFlight]);
    },
    isClosed: () => closed,
  };
}

/**
 * Teardown steps that must succeed. A step fails when it throws, or when the
 * command result it returns exited non-zero or timed out; the failure is kept
 * and the next step still runs.
 */
export function createCleanupSteps(report: (message: string) => void = console.warn): {
  failed: string[];
  run: (label: string, step: () => Promise<{ exitCode: number; timedOut: boolean; stderr: string } | void>) => Promise<void>;
} {
  const failed: string[] = [];
  return {
    failed,
    async run(label, step) {
      try {
        const result = await step();
        if (result?.timedOut) throw new Error('timed out');
        if (result && result.exitCode !== 0) throw new Error(`exit code ${result.exitCode}: ${result.stderr.trim()}`);
      } catch (err) {
        const message = `${label}: ${errorText(err)}`;
        failed.push(message);
        report(`  cleanup: ${message}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The smoke
// ---------------------------------------------------------------------------

class SmokeSetupError extends Error {}

const failures: string[] = [];

function check(cond: boolean, label: string, seen?: unknown): void {
  const suffix = seen === undefined ? '' : ` (observed: ${JSON.stringify(seen)?.slice(0, 300)})`;
  if (cond) {
    console.log(`  OK  ${label}${suffix}`);
  } else {
    console.log(`  FAIL  ${label}${suffix}`);
    failures.push(label);
  }
}

/** A measured fact that no assertion depends on. Printed in the OK form so the driver shows it. */
function observe(label: string, value: unknown): void {
  console.log(`  OK  observed: ${label}: ${JSON.stringify(value)}`);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await delay(500);
  }
  return undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Far more than the pipes between the two sides hold, so the archiving side cannot finish while held. */
const CONVERSATION_BYTES = 8 * 1024 * 1024;

interface CopyGroupCheckInput {
  accountA: string;
  accountB: string;
  /** Claude config directory of each account. */
  from: string;
  to: string;
  /** The `projects/` directory name of the session's worktree. */
  projectDirName: string;
  cwd: string;
  /** Where the records of these copies are kept; the caller removes it. */
  manifestDir: string;
  run: (username: string, command: string, stdin?: string) => Promise<string>;
  check: (cond: boolean, label: string, seen?: unknown) => void;
  observe: (label: string, value: unknown) => void;
}

type Side = 'archive' | 'extract';

/** An unusual duration, so that the process can be found by its command line. */
const UNNAMED_SLEEP_SECONDS = 3217;

/**
 * What becomes of a copy's processes when only their elevation wrappers are
 * killed, and what naming the process group costs a copy. It drives the real
 * `ConversationCarryOver` over a generated conversation, so the elevation, the
 * group line, `tar` and the manifest are production's. What is added: the first
 * flush to the receiving side is held, so that a copy is known to be running
 * while its wrappers are killed. A last copy never writes its group line.
 */
async function runCopyGroupChecks(input: CopyGroupCheckInput): Promise<void> {
  const { ConversationCarryOver } = await import('../../packages/server/src/services/conversation-carry-over.js');
  const { ConversionManifestStore } = await import('../../packages/server/src/services/conversion-manifest.js');
  const { probeProcessGroupAsUser, runAsUser, spawnAsUser } = await import(
    '../../packages/server/src/services/privilege-elevation.js'
  );
  const { shellEscape } = await import('../../packages/server/src/services/elevation-args.js');

  const carry = async (options: { killWrappers: boolean; withoutGroupLine?: boolean }): Promise<void> => {
    const sessionId = crypto.randomUUID();
    const conversation = crypto.randomUUID();
    const line = `${JSON.stringify({
      type: 'user',
      sessionId: conversation,
      cwd: input.cwd,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'x'.repeat(1000) },
    })}\n`;
    const transcript = `${input.from}/projects/${input.projectDirName}/${conversation}.jsonl`;
    await input.run(
      input.accountA,
      `umask 077; cat > ${shellEscape(transcript)}`,
      line.repeat(Math.ceil(CONVERSATION_BYTES / line.length)),
    );

    const spawnedAt = new Map<Side, number>();
    const namedAt = new Map<Side, number>();
    const groups = new Map<Side, { pgid: number; username: string }>();
    const wrappers = new Map<Side, SpawnAsUserResult>();
    const ended: Side[] = [];
    const endedWhileAlive: string[] = [];
    const stagings = new Set<string>();
    const bothNamed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    if (!options.killWrappers) release.resolve();

    const groupState = async (side: Side): Promise<string> => {
      const group = groups.get(side)!;
      return (await probeProcessGroupAsUser(group.pgid, group.username, { timeoutMs: 20_000 })).state;
    };

    class WatchedManifest extends ConversionManifestStore {
      override async append(entries: Array<ManifestEntry | CopyRecord>): Promise<void> {
        for (const entry of entries) {
          stagings.add(entry.staging);
          if (!('kind' in entry)) continue;
          if (entry.kind === 'copy-started' && entry.pgid !== undefined) {
            namedAt.set(entry.side, performance.now());
            groups.set(entry.side, { pgid: entry.pgid, username: entry.user });
            if (groups.size === 2) bothNamed.resolve();
          }
          if (entry.kind === 'copy-ended' && groups.has(entry.side)) {
            const state = await groupState(entry.side);
            if (state !== 'gone') endedWhileAlive.push(`${entry.side}: ${state}`);
            ended.push(entry.side);
          }
        }
        await super.append(entries);
      }
    }
    const manifest = new WatchedManifest(input.manifestDir);

    const service = new ConversationCarryOver({
      getContinueTemplate: () => 'claude --resume {{conversationId}}',
      getEmbeddedEngine: () => undefined,
      getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: '' }),
      readConfigDir: async () => ({ ok: false, reason: 'the directories are given' }),
      manifest,
      spawnAsUserImpl: (opts) => {
        const side: Side = opts.username === input.accountA ? 'archive' : 'extract';
        spawnedAt.set(side, performance.now());
        const unnamed = options.withoutGroupLine && side === 'extract';
        const child = spawnAsUser(unnamed ? { ...opts, command: `exec sleep ${UNNAMED_SLEEP_SECONDS}` } : opts);
        wrappers.set(side, child);
        if (side === 'archive') return child;
        // The real sink, with only `flush` held back: the copy waits on it after each write.
        const held: FileSink['flush'] = async () => {
          await release.promise;
          return child.stdin.flush();
        };
        const stdin = new Proxy(child.stdin, {
          get: (sink, key) => {
            if (key === 'flush') return held;
            const value: unknown = Reflect.get(sink, key);
            return typeof value === 'function' ? value.bind(sink) : value;
          },
        });
        return { ...child, stdin };
      },
    });

    const copying = service
      .carry({
        sessionId,
        workers: [
          {
            id: 'w-1',
            type: 'agent',
            sdkSessionId: conversation,
            liveSessionId: conversation,
            agentId: null,
            embeddedAgentId: null,
            createdAt: new Date().toISOString(),
          },
        ],
        fromUsername: input.accountA,
        toUsername: input.accountB,
        cwd: input.cwd,
        directories: { terminal: { from: input.from, to: input.to } },
        resolvedSince: Date.now() - 1000,
        resolvedUntil: Date.now(),
        isOwnedByPreviousOwner: async () => true,
      })
      .then(
        async (carried) => {
          await carried.remove();
          return null;
        },
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );

    /** The processes with the unnamed side's command line. A listing that fails throws. */
    const unnamedProcesses = async (): Promise<Array<{ pid: number; sid: number }>> => {
      const listing = await input.run(input.accountB, 'ps -e -o pid=,sid=,args=');
      return listing.split('\n').flatMap((row) => {
        const [pid, sid, ...args] = row.trim().split(/\s+/);
        return args.join(' ') === `sleep ${UNNAMED_SLEEP_SECONDS}` ? [{ pid: Number(pid), sid: Number(sid) }] : [];
      });
    };
    let unnamedChild: number | undefined;
    if (options.withoutGroupLine) {
      let settled = false;
      void copying.then(() => {
        settled = true;
      });
      while (unnamedChild === undefined && !settled) {
        const wrapper = wrappers.get('extract')?.subprocess.pid;
        if (wrapper !== undefined) unnamedChild = (await unnamedProcesses()).find((found) => found.sid === wrapper)?.pid;
        if (unnamedChild === undefined) await delay(200);
      }
    }

    if (options.killWrappers) {
      try {
        const named = await Promise.race([bothNamed.promise.then(() => true), delay(30_000).then(() => false)]);
        input.check(named, '(copy) both sides named their process group while the copy was held');
        if (named) {
          for (const side of ['archive', 'extract'] as const) wrappers.get(side)!.subprocess.kill(9);
          await delay(2000);
          for (const side of ['archive', 'extract'] as const) {
            const state = await groupState(side);
            input.observe(`(copy) after SIGKILL of the ${side} wrapper only, its process group is`, state);
          }
          input.check(ended.length === 0, '(copy) no copy-ended is written while the server is still waiting', ended);
        }
      } finally {
        release.resolve();
      }
    }

    const failure = await copying;
    const stagingLeft = async (): Promise<string> => {
      let left = '';
      for (const staging of stagings) {
        left += await input.run(input.accountB, `find ${shellEscape(input.to)} -maxdepth 1 -name ${shellEscape(staging)}`);
      }
      return left.trim();
    };
    input.check(stagings.size > 0, '(copy) control: the staging directory of this copy is on record');
    const stagingFound = await stagingLeft();
    input.check(stagingFound === '', '(copy) no staging directory of this copy is left in the shared account', stagingFound);
    if (options.withoutGroupLine) {
      input.check(
        failure?.includes('did not report its process group') === true,
        '(copy) a copy that never names its group fails',
        failure,
      );
      input.check(
        !(await manifest.isStopUnconfirmed(sessionId)),
        '(copy) and needs no administrator: nothing of it was found left',
      );
      input.check(unnamedChild !== undefined, "(copy) control: this copy's unnamed child was seen running before the failure");
      const left = await unnamedProcesses();
      input.check(left.length === 0, '(copy) that child, and anything like it, is no longer running', { unnamedChild, left });
      await input.run(input.accountA, `rm -f -- ${shellEscape(transcript)}`);
      await manifest.delete(sessionId);
      return;
    }
    if (options.killWrappers) {
      input.check(failure !== null, '(copy) a copy whose wrappers were killed fails', failure);
    } else {
      input.check(failure === null, '(copy) control: the generated conversation copies', failure);
      const started = performance.now();
      await runAsUser({ username: input.accountA, command: 'true', cwd: '/', timeoutMs: 30_000 });
      const took = (side: Side) => Math.round(namedAt.get(side)! - spawnedAt.get(side)!);
      input.observe('(copy) ms one elevated `true` takes, for comparison', Math.round(performance.now() - started));
      input.observe(
        '(copy) ms from spawn to the group being recorded; the copy waits for both, one after the other',
        { archive: took('archive'), extract: took('extract') },
      );
    }
    input.check(
      endedWhileAlive.length === 0,
      '(copy) every copy-ended was written only after its process group was gone',
      endedWhileAlive,
    );
    input.check(ended.length === 2, '(copy) control: a copy-ended was written for both sides', ended);
    for (const side of ['archive', 'extract'] as const) {
      input.check((await groupState(side)) === 'gone', `(copy) nothing of the ${side} side is left running`);
    }
    await input.run(input.accountA, `rm -f -- ${shellEscape(transcript)}`);
    input.check(
      (await input.run(input.accountB, `find ${shellEscape(input.to)} -name ${shellEscape(`${conversation}.jsonl`)}`)).trim() === '',
      '(copy) nothing is left in the shared account',
    );
    await manifest.delete(sessionId);
  };

  await carry({ killWrappers: false });
  await carry({ killWrappers: true });

  // What the check for a copy without a group line stands on: everything below
  // the elevation stays in the wrapper's session.
  const probe = spawnAsUser({ username: input.accountB, command: 'ps -o sid= -p $$', cwd: '/', ownSession: true });
  await probe.stdin.end();
  const [printed] = await Promise.all([
    new Response(probe.subprocess.stdout).text(),
    new Response(probe.subprocess.stderr).text(),
    probe.subprocess.exited,
  ]);
  input.check(
    Number(printed.trim().split('\n').at(-1)) === probe.subprocess.pid,
    "(copy) a command run through the elevation is in the session of the server's own child",
    { sid: printed.trim(), pid: probe.subprocess.pid },
  );
  await carry({ killWrappers: false, withoutGroupLine: true });
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      console.error(USAGE);
      return 2;
    }
    throw err;
  }
  if (parsed.kind === 'skip') {
    console.log(`SKIP: ${USAGE} (needs two accounts without Claude Code state and the CLI in ${CLI_DIR})`);
    return 0;
  }
  const { accountA, accountB } = parsed;
  process.chdir('/');

  // `os.userInfo()` reads the environment, which `docker compose exec` does not fill in.
  const whoami = Bun.spawnSync(['id', '-un']);
  const invokingName = whoami.exitCode === 0 ? whoami.stdout.toString().trim() : os.userInfo().username;
  for (const name of [invokingName, accountA, accountB]) {
    const groups = Bun.spawnSync(['id', '-nG', name]);
    if (groups.exitCode !== 0 || !isMemberOfGroup(groups.stdout.toString(), SHARED_GROUP)) {
      console.error(`cannot run: '${name}' does not resolve or is not a member of '${SHARED_GROUP}'`);
      return 2;
    }
  }
  const pinnedVersionFile = Bun.file(`${CLI_DIR}/claude-version`);
  if (!(await pinnedVersionFile.exists())) {
    console.error(`cannot run: no pinned CLI at ${CLI_DIR} (this smoke runs in the verification container)`);
    return 2;
  }
  const pinnedVersion = (await pinnedVersionFile.text()).trim();
  const fixtures = await statFile(FIXTURE_ACCOUNTS_FILE).then(
    async ({ uid, mode }) => ({ uid, mode, text: await Bun.file(FIXTURE_ACCOUNTS_FILE).text() }),
    () => null,
  );
  const refusal = fixtureRefusal(fixtures, [accountA, accountB]);
  if (refusal !== null) {
    console.error(`cannot run: ${refusal}`);
    return 2;
  }

  // Must be set before any module that reads `serverConfig` at load time.
  process.env.AUTH_MODE = 'multi-user';
  const scratchResult = await createDisposableMultiUserHome('ac-carry-over-smoke-', { group: SHARED_GROUP });
  if (!scratchResult.ok) {
    console.error(`cannot run: cannot build the scratch root: ${scratchResult.reason}`);
    return 2;
  }
  const scratchRoot = scratchResult.path;
  const prevUmask = scratchResult.prevUmask;
  // A throw is handled as a refusal: the umask and the first scratch root must not be left behind.
  const homeResult = await createDisposableMultiUserHome('ac-carry-over-smoke-home-', { group: SHARED_GROUP }).catch(
    (err: unknown) => ({ ok: false as const, reason: errorText(err) }),
  );
  if (!homeResult.ok) {
    process.umask(prevUmask);
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => {});
    console.error(`cannot run: cannot build a disposable AGENT_CONSOLE_HOME: ${homeResult.reason}`);
    return 2;
  }
  const home = homeResult.path;
  process.env.AGENT_CONSOLE_HOME = home;

  const { runAsUser, rmRecursiveAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');

  /** Run as an account, in its login shell; a non-zero exit is a setup failure. */
  const runOrThrow = async (username: string, command: string, stdin?: string): Promise<string> => {
    const result = await runAsUser({ username, command, cwd: '/', stdin, timeoutMs: 60_000 });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new SmokeSetupError(`as ${username}: \`${command}\` exited ${result.exitCode}: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
  const gate = createTeardownGate();
  /** `runOrThrow` for the run itself; the teardown uses `runOrThrow` directly. */
  const must = (username: string, command: string, stdin?: string): Promise<string> =>
    gate.run(() => runOrThrow(username, command, stdin));

  let stub: StubAnthropicApi | undefined;
  let ctx: AppContext | undefined;
  let shutdown: ((c: AppContext) => Promise<void>) | undefined;
  let appServer: ReturnType<typeof Bun.serve> | undefined;
  let scratchRepoCleanup: (() => Promise<void>) | undefined;
  const sessionIds: string[] = [];
  const safeDirPaths = new Set<string>();
  /** Accounts this run wrote to, with their `~/.profile` as it was (null: there was none). */
  const touched = new Map<string, string | null>();

  const removals = createCleanupSteps();
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      // First: no further write into a home, and none still under way.
      await gate.close();
      process.umask(prevUmask);
      if (ctx) {
        for (const sid of sessionIds) {
          await removals.run(`session ${sid}`, async () => {
            await ctx?.sessionManager.deleteSession(sid);
          });
        }
        await removals.run('the server context', async () => {
          if (ctx) await shutdown?.(ctx);
        });
      }
      await removals.run('the server', async () => {
        await appServer?.stop(true);
      });
      await removals.run('the stub API', async () => {
        await stub?.stop();
      });

      for (const target of buildSafeDirectoryTargets(accountA, accountB, invokingName)) {
        const username = target.elevated ? target.username : null;
        await removals.run(`safe.directory of ${target.username}`, async () => {
          const read = interpretGitConfigGetAll(
            await runAsUser({ username, command: 'git config --global --get-all safe.directory', cwd: '/', timeoutMs: 30_000 }),
          );
          if (!read.ok) throw new Error(read.reason);
          for (const value of findSafeDirectoryResidue(read.lines, [...safeDirPaths], [scratchRoot, home])) {
            await removals.run(`safe.directory entry ${value} of ${target.username}`, () =>
              runAsUser({ username, command: buildSafeDirectoryUnsetCommand(value), cwd: '/', timeoutMs: 30_000 }),
            );
          }
        });
      }

      for (const [account, profile] of touched) {
        await removals.run(`${account}'s home`, async () => {
          const userHome = (await runOrThrow(account, 'printf %s "$HOME"')).trim();
          const remove = (name: string) =>
            removals.run(`${account}'s ${name}`, () =>
              rmRecursiveAsUser(path.join(userHome, name), account, { timeoutMs: 60_000 }),
            );
          for (const name of CLAUDE_STATE) await remove(name);
          if (profile === null) await remove('.profile');
          else {
            await removals.run(`${account}'s .profile`, async () => {
              await runOrThrow(account, 'cat > "$HOME/.profile"', profile);
            });
          }
        });
      }

      for (const dir of [home, scratchRoot]) {
        // Each owner can remove only its own part, so a single attempt may fail; what is left at the end counts.
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        for (const account of [accountA, accountB]) {
          await rmRecursiveAsUser(dir, account, { timeoutMs: 60_000 }).catch(() => {});
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
        await removals.run(`scratch directory ${dir}`, async () => {
          if (existsSync(dir)) throw new Error('could not be removed');
        });
      }
      await removals.run('scratch repository', async () => {
        await scratchRepoCleanup?.();
      });
    })();
    return cleanupPromise;
  };
  /** Set once a signal asked the run to stop: the exit status that says so. */
  let interruptedStatus: number | undefined;
  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => {
      interruptedStatus ??= status;
      void cleanup().then(() => process.exit(interruptedStatus));
    });
  }

  try {
    const { lookupOsUser } = await import('../../packages/server/src/services/os-user-lookup.js');
    const osUserA = await lookupOsUser(accountA);
    const osUserB = await lookupOsUser(accountB);
    if (!osUserA || !osUserB) throw new SmokeSetupError('both accounts must exist; this smoke creates none');
    for (const account of [accountA, accountB]) {
      if (account === invokingName) throw new SmokeSetupError(`'${account}' is the invoking user; nothing would be elevated`);
      const listing = `ls -d ${CLAUDE_STATE.map((name) => `"$HOME/${name}"`).join(' ')} 2>/dev/null || true`;
      const state = (await must(account, listing)).trim();
      if (state !== '') {
        throw new SmokeSetupError(`${account} already has Claude Code state (${state}); this smoke writes and removes it`);
      }
    }

    // ---- The CLI and the stub ----
    stub = startStubAnthropicApi();
    const api_ = stub;
    for (const account of [accountA, accountB]) {
      // A failed read throws: taken for "no profile", the cleanup would delete the file.
      const hasProfile = (await must(account, 'if [ -e "$HOME/.profile" ]; then echo yes; fi')).trim() === 'yes';
      touched.set(account, hasProfile ? await must(account, 'cat "$HOME/.profile"') : null);
      await must(account, 'cat >> "$HOME/.profile"', buildProfileBlock(stub.baseUrl, STUB_API_KEY, CLI_DIR));
      const version = (await must(account, 'claude --version')).trim();
      observe(`claude --version as ${account}`, version);
      check(version.startsWith(`${pinnedVersion} `), `${account}'s claude is the pinned ${pinnedVersion}`, version);
    }
    const sdkPackage = Bun.resolveSync(
      '@anthropic-ai/claude-agent-sdk',
      path.join(import.meta.dir, '../../packages/embedded-agent/src'),
    );
    const sdkMeta = (await Bun.file(path.join(path.dirname(sdkPackage), 'package.json')).json()) as {
      version: string;
      claudeCodeVersion: string;
    };
    observe('the SDK version and the Claude Code floor it declares (the engine runs the installed CLI)', `${sdkMeta.version} / ${sdkMeta.claudeCodeVersion}`);

    // ---- The server, in this process ----
    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    shutdown = shutdownAppContext;
    const { api } = await import('../../packages/server/src/routes/api.js');
    const { onApiError } = await import('../../packages/server/src/lib/error-handler.js');
    const { createMcpApp } = await import('../../packages/server/src/mcp/mcp-server.js');
    const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');
    const { MultiUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
    const { deleteWorktree } = await import('../../packages/server/src/services/worktree-deletion-service.js');
    const { readLiveConversation } = await import('../../packages/server/src/services/claude-live-session.js');
    const { CLAUDE_SDK_AGENT_ID } = await import('../../packages/server/src/services/embedded-agents/claude-sdk-builtin.js');
    const serverSrcDir = path.join(import.meta.dir, '../../packages/server/src');
    // The value is resolved from the server's own directory; the type is the one its routes have.
    const { Hono } = (await import(Bun.resolveSync('hono', serverSrcDir))) as { Hono: new () => typeof api };

    let mcpBaseUrl = '';
    const userRepoDb = await createDatabaseForTest();
    const context = await createTestContext({
      userMode: await MultiUserMode.create(bunPtyProvider, new SqliteUserRepository(userRepoDb)),
      getMcpBaseUrl: () => mcpBaseUrl,
    });
    ctx = context;
    const userA = await context.userRepository.upsertByOsUid(osUserA.uid, accountA, osUserA.homeDir);
    await context.userRepository.upsertByOsUid(osUserB.uid, accountB, osUserB.homeDir);
    context.userMode.authenticate = () => userA;

    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('appContext', context);
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
    app.route(
      '',
      createMcpApp({
        isManagedSession: () => false,
        sessionManager: context.sessionManager,
        repositoryManager: context.repositoryManager,
        agentManager: context.agentManager,
        agentDirectory: context.agentDirectory,
        timerManager: context.timerManager,
        conditionalWakeupManager: context.conditionalWakeupManager,
        interactiveProcessManager: context.interactiveProcessManager,
        worktreeService: context.worktreeService,
        annotationService: context.annotationService,
        interSessionMessageService: context.interSessionMessageService,
        suggestSessionMetadata: context.suggestSessionMetadata,
        createWorktreeWithSession,
        deleteWorktree,
        userRepository: context.userRepository,
        artifactRepository: context.artifactRepository,
        bookmarkRepository: context.bookmarkRepository,
        broadcastToApp: context.broadcastToApp,
        fetchPullRequestUrl: context.fetchPullRequestUrl,
        findOpenPullRequest: context.findOpenPullRequest,
        mcpTokenRegistry: context.mcpTokenRegistry,
      }),
    );
    appServer = Bun.serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    mcpBaseUrl = `http://127.0.0.1:${appServer.port}/mcp`;

    // Gated too: a conversion under way writes into the shared account's home.
    const request = (method: string, url: string, body?: unknown): Promise<{ status: number; body: unknown }> =>
      gate.run(async () => {
        const res: Response = await app.request(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      });

    // ---- Scratch repository bound to account B as its shared account ----
    const scratch = await createScratchGitRepo({ parentDir: path.join(scratchRoot, 'repo'), name: 'r-' });
    scratchRepoCleanup = () => scratch.cleanup();
    // `mkdtemp` made the top directory 0700; open it to the group only.
    Bun.spawnSync(['chmod', '-R', 'g+rwX', scratch.dir]);
    safeDirPaths.add(scratch.dir);
    const registered = await request('POST', '/api/repositories', { path: scratch.dir });
    const repo = (registered.body as { repository?: { id: string; path: string } }).repository;
    if (registered.status !== 201 || !repo) {
      throw new SmokeSetupError(`registering the repository returned ${registered.status}: ${JSON.stringify(registered.body)}`);
    }
    safeDirPaths.add(repo.path);
    const shared = await request('POST', '/api/shared-accounts', { username: accountB });
    const bound = await request('PATCH', `/api/repositories/${repo.id}`, { sharedAccountUsername: accountB });
    if (shared.status !== 201 || bound.status !== 200) {
      throw new SmokeSetupError(`binding ${accountB} returned ${shared.status} / ${bound.status}`);
    }
    await context.worktreeService.bootstrapSafeDirectoryForUser(accountB, repo.path);

    // ---- Two worktrees (one per session), then each account's CLI config ----
    const makeWorktree = async (branch: string): Promise<{ branch: string; path: string }> => {
      const result = await createWorktreeWithSession(
        {
          repoPath: repo.path,
          repoId: repo.id,
          branch,
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          context: { createdBy: userA.id },
          requestUsername: accountA,
        },
        context.sessionManager,
        context.worktreeService,
      );
      if (!result.success || !result.worktree) throw new SmokeSetupError(`creating worktree ${branch} failed: ${result.error}`);
      safeDirPaths.add(result.worktree.path);
      return { branch: result.worktree.branch, path: result.worktree.path };
    };
    const terminalTree = await makeWorktree('smoke-carry-terminal');
    const embeddedTree = await makeWorktree('smoke-carry-embedded');
    const profileDirTree = await makeWorktree('smoke-carry-profile-dir');
    const repoDirTree = await makeWorktree('smoke-carry-repo-dir');
    const noisyProfileTree = await makeWorktree('smoke-carry-noisy-profile');
    const folders = [repo.path, terminalTree.path, embeddedTree.path, profileDirTree.path, repoDirTree.path, noisyProfileTree.path];
    const claudeConfig = buildClaudeConfig(STUB_API_KEY, [...new Set(folders.flatMap((f) => [f, realpathSync(f)]))]);
    for (const account of [accountA, accountB]) {
      // The shared account's config directory has to exist, as it does once the account has logged in.
      await must(account, 'umask 077; mkdir -p "$HOME/.claude" && cat > "$HOME/.claude.json"', claudeConfig);
    }

    /** Wait for a request carrying every marker, then report which forbidden ones it also carries. */
    const turnRequest = async (since: number, wanted: string[], forbidden: string[], timeoutMs = 90_000) =>
      (await waitFor(() => {
        const found = findTurnRequest(api_.requests.slice(since), wanted, forbidden);
        return found.found ? found : undefined;
      }, timeoutMs)) ?? ({ found: false } as const);

    /** Inside the gate, so that the teardown waits for a creation under way and then deletes it. */
    const createSession = (...args: Parameters<typeof context.sessionManager.createSession>) =>
      gate.run(async () => {
        const session = await context.sessionManager.createSession(...args);
        sessionIds.push(session.id);
        return session;
      });

    // =======================================================================
    console.log('==> (1) terminal agent: a turn, /clear, one turn, convert, resume as the shared account');
    const terminal = await createSession(
      {
        type: 'worktree',
        repositoryId: repo.id,
        worktreeId: terminalTree.branch,
        locationPath: terminalTree.path,
        agentId: 'claude-code-builtin',
      },
      { createdBy: userA.id },
    );
    const agentWorkerId = terminal.workers.find((w) => w.type === 'agent')?.id;
    if (!agentWorkerId) throw new SmokeSetupError('the terminal session has no agent worker');
    const agentWorker = () => {
      const worker = context.sessionManager.getWorker(terminal.id, agentWorkerId);
      return worker?.type === 'agent' ? worker : undefined;
    };
    const liveRecord = async (username: string) => {
      const pty = agentWorker()?.pty;
      if (!pty) return undefined;
      const configDir = path.join((username === accountA ? osUserA : osUserB).homeDir, '.claude');
      const live = await readLiveConversation({ username, ptyPid: pty.pid, cwd: terminalTree.path, configDir, timeoutMs: 20_000 });
      return live.kind === 'live' ? live.sessionId : undefined;
    };
    const screen = async (): Promise<string> => {
      const history = await context.sessionManager.getWorkerOutputHistory(terminal.id, agentWorkerId);
      // eslint-disable-next-line no-control-regex
      return (history?.data ?? '').replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, ' ').replace(/\s+/g, ' ').slice(-1500);
    };
    const type = async (text: string): Promise<void> => {
      context.sessionManager.writeWorkerInput(terminal.id, agentWorkerId, text);
      await delay(1000);
      context.sessionManager.writeWorkerInput(terminal.id, agentWorkerId, '\r');
    };
    /** Type a turn and wait until the CLI has sent it and had time to store the reply. */
    const turn = async (text: string, forbidden: string[]) => {
      const since = api_.requests.length;
      await type(text);
      const sent = await turnRequest(since, [text], forbidden);
      if (!sent.found) throw new SmokeSetupError(`the CLI never sent '${text}'. Terminal: ${await screen()}`);
      await delay(6000);
      return sent;
    };
    const waitForPrompt = async (username: string): Promise<string> => {
      const id = await waitFor(() => liveRecord(username), 90_000);
      if (id === undefined) throw new SmokeSetupError(`no running CLI seen as ${username}. Terminal: ${await screen()}`);
      await delay(6000);
      return id;
    };

    const assignedId = await waitForPrompt(accountA);
    await turn('TURN-BEFORE-CLEAR', []);
    await type('/clear');
    const liveId = await waitFor(async () => {
      const id = await liveRecord(accountA);
      return id !== undefined && id !== assignedId ? id : undefined;
    }, 60_000);
    if (liveId === undefined) throw new SmokeSetupError(`/clear did not start a new conversation. Terminal: ${await screen()}`);
    await delay(3000);
    const afterClear = await turn('TURN-AFTER-CLEAR', ['TURN-BEFORE-CLEAR']);
    check(afterClear.leaked.length === 0, "the previous owner's turn after /clear does not carry the earlier turn", afterClear.leaked);

    // ---- (2) the record of the running CLI ----
    const storedId = agentWorker()?.sdkSessionId;
    const readStarted = performance.now();
    const recordId = await liveRecord(accountA);
    observe('ms one re-read of a running CLI\'s record takes', Math.round(performance.now() - readStarted));
    check(storedId === assignedId, 'the server still holds the id it assigned at spawn', { storedId, assignedId });
    check(
      recordId === liveId && recordId !== storedId,
      `(2) the production reader, as ${accountA} through real elevation, reads the post-/clear conversation from the live record`,
      { recordId, storedId },
    );
    const sessionsDir = (await must(accountA, 'stat -c "%a %U" "$HOME/.claude/sessions"')).trim();
    check(sessionsDir === `700 ${accountA}`, '(2) the record directory is mode 0700, owned by the previous owner', sessionsDir);
    let unelevated: string;
    try {
      unelevated = `readable: ${readdirSync(path.join(osUserA.homeDir, '.claude', 'sessions')).join(',')}`;
    } catch (err) {
      unelevated = (err as NodeJS.ErrnoException).code ?? errorText(err);
    }
    check(unelevated === 'EACCES', '(2) negative control: the service user cannot list it without elevation', unelevated);

    // ---- Negative control: nothing to resume before the conversion ----
    const resumeBefore = await runAsUser({
      username: accountB,
      command: `claude -p --resume ${shellQuote(liveId)} NEGATIVE-CONTROL-PROBE </dev/null`,
      cwd: terminalTree.path,
      timeoutMs: 60_000,
    });
    check(
      resumeBefore.exitCode !== 0 && `${resumeBefore.stdout}${resumeBefore.stderr}`.includes('No conversation found'),
      `negative control: before conversion ${accountB} cannot resume the conversation`,
      { exitCode: resumeBefore.exitCode, output: `${resumeBefore.stdout}${resumeBefore.stderr}`.trim().slice(0, 150) },
    );

    // ---- Convert ----
    let since = api_.requests.length;
    // Timed from the smoke alone: from the second read of the record to the stop it precedes.
    const gapDeps = Reflect.get(context.sessionOwnershipConversionService, 'deps') as {
      confirmLiveConversations: (...args: unknown[]) => Promise<void>;
      pauseSession: (...args: unknown[]) => Promise<unknown>;
    };
    const { confirmLiveConversations, pauseSession } = gapDeps;
    const at: Record<'readStart' | 'readEnd' | 'stopRequested' | 'stopped', number> = {
      readStart: 0,
      readEnd: 0,
      stopRequested: 0,
      stopped: 0,
    };
    gapDeps.confirmLiveConversations = async (...args) => {
      at.readStart = performance.now();
      await confirmLiveConversations(...args);
      at.readEnd = performance.now();
    };
    gapDeps.pauseSession = async (...args) => {
      at.stopRequested = performance.now();
      const result = await pauseSession(...args);
      at.stopped = performance.now();
      return result;
    };
    const converted = await request('POST', `/api/sessions/${terminal.id}/convert-to-shared`);
    Object.assign(gapDeps, { confirmLiveConversations, pauseSession });
    observe('ms from the start of the second read to the stop request', Math.round(at.stopRequested - at.readStart));
    observe('ms from the end of the second read to the stop request', Math.round(at.stopRequested - at.readEnd));
    observe('ms from the stop request until the session is paused', Math.round(at.stopped - at.stopRequested));
    const convertedBody = converted.body as { outcome?: string; error?: string } | null;
    check(
      converted.status === 200 && convertedBody?.outcome === 'converted',
      'the conversion through the real route reports converted',
      { status: converted.status, outcome: convertedBody?.outcome, error: convertedBody?.error },
    );

    const delivered = await turnRequest(since, [DIGEST_TAG], [], 150_000);
    if (!delivered.found) {
      check(false, `(1) ${accountB}'s resumed CLI sends the completion notice`, await screen());
    } else {
      const first = checkFirstRequest(
        api_.requests.slice(since),
        DIGEST_TAG,
        [COMPLETION_ENTRY, 'TURN-AFTER-CLEAR'],
        ['TURN-BEFORE-CLEAR'],
      );
      check(
        first.found && first.missing.length === 0,
        `(1) ${accountB}'s first request after conversion carries the completion message's entry and the post-/clear turn`,
        first.found ? first.missing : undefined,
      );
      check(first.found && first.leaked.length === 0, '(1) and not the turn from before /clear');
      observe(
        'the completion text itself is inline in that request',
        findTurnRequest(api_.requests.slice(since), ['The conversion is complete'], []).found,
      );
      await delay(8000);
      check((await liveRecord(accountB)) === liveId, `(1) ${accountB}'s running CLI is on the carried conversation`);
      since = api_.requests.length;
      const next = await turn('TURN-AFTER-CONVERSION', ['TURN-BEFORE-CLEAR']);
      const withHistory = findTurnRequest(
        api_.requests.slice(since),
        ['TURN-AFTER-CONVERSION', 'TURN-AFTER-CLEAR'],
        ['TURN-BEFORE-CLEAR'],
      );
      check(
        withHistory.found && withHistory.leaked.length === 0 && next.leaked.length === 0,
        '(1) its next typed turn carries the post-/clear turn only',
      );
    }

    // ---- The copy, on the real filesystem ----
    const transcript = `${liveId}.jsonl`;
    const stat = (
      await must(accountB, `find "$HOME/.claude/projects" -name ${shellQuote(transcript)} -exec stat -c '%U %a %h' {} +`)
    ).trim();
    check(stat === `${accountB} 600 1`, `the copied transcript is ${accountB}'s own file: owner, mode 0600, one link`, stat);
    const staging = (await must(accountB, "find \"$HOME/.claude\" -name '.ac-carry-*'")).trim();
    check(staging === '', 'no staging is left in the shared account', staging);
    const original = (await must(accountA, `find "$HOME/.claude/projects" -name ${shellQuote(transcript)}`)).trim();
    check(original !== '', "the previous owner's transcript is still there", original !== '');

    // =======================================================================
    /**
     * One conversion in which an account keeps its Claude files somewhere other
     * than `~/.claude`. `dirs` are written as each account's shell expands them.
     */
    const carryBetweenConfigDirs = async (
      label: string,
      marker: string,
      tree: { branch: string; path: string },
      dirs: { from: string; to: string },
    ): Promise<void> => {
      console.log(`==> ${label}`);
      try {
        for (const [account, dir] of [[accountA, dirs.from], [accountB, dirs.to]] as const) {
          // Without `CLAUDE_CONFIG_DIR` the CLI reads `~/.claude.json`, written above.
          if (dir !== '$HOME/.claude') {
            await must(account, `umask 077; mkdir -p "${dir}" && cat > "${dir}/.claude.json"`, claudeConfig);
          }
        }
        const session = await createSession(
          {
            type: 'worktree',
            repositoryId: repo.id,
            worktreeId: tree.branch,
            locationPath: tree.path,
            agentId: 'claude-code-builtin',
          },
          { createdBy: userA.id },
        );
        const workerId = session.workers.find((w) => w.type === 'agent')?.id;
        if (!workerId) throw new SmokeSetupError('the session has no agent worker');
        const running = await waitFor(async () => {
          const records = await must(accountA, `ls "${dirs.from}/sessions" 2>/dev/null || true`);
          return records.includes('.json') ? true : undefined;
        }, 90_000);
        if (!running) throw new SmokeSetupError(`no CLI of ${accountA} is running with its files in ${dirs.from}`);
        await delay(6000);
        const before = api_.requests.length;
        context.sessionManager.writeWorkerInput(session.id, workerId, marker);
        await delay(1000);
        context.sessionManager.writeWorkerInput(session.id, workerId, '\r');
        if (!(await turnRequest(before, [marker], [])).found) throw new SmokeSetupError(`the CLI never sent '${marker}'`);
        await delay(6000);

        const since = api_.requests.length;
        const converted = await request('POST', `/api/sessions/${session.id}/convert-to-shared`);
        const body = converted.body as { outcome?: string; error?: string } | null;
        check(converted.status === 200 && body?.outcome === 'converted', `${label}: the conversion reports converted`, {
          status: converted.status,
          outcome: body?.outcome,
          error: body?.error,
        });
        await turnRequest(since, [DIGEST_TAG], [], 150_000);
        const first = checkFirstRequest(api_.requests.slice(since), DIGEST_TAG, [marker], []);
        check(
          first.found && first.missing.length === 0,
          `${label}: the worker resumed as ${accountB} sees the carried conversation`,
        );
        const copied = (
          await must(accountB, `grep -l ${shellQuote(marker)} "${dirs.to}"/projects/*/*.jsonl 2>/dev/null || true`)
        ).trim();
        check(copied !== '', `${label}: the conversation is under ${accountB}'s ${dirs.to}`, copied);
      } catch (err) {
        check(false, `${label} ran to its end`, errorText(err));
      }
    };

    // The shared account's login profile alone: the two accounts then differ.
    await must(accountB, 'cat >> "$HOME/.profile"', 'export CLAUDE_CONFIG_DIR="$HOME/claude-alt-profile"\n');
    await carryBetweenConfigDirs("the shared account's config directory set by its login profile", 'TURN-PROFILE-DIR', profileDirTree, {
      from: '$HOME/.claude',
      to: '$HOME/claude-alt-profile',
    });
    await must(accountB, 'cat > "$HOME/.profile"', (touched.get(accountB) ?? '') + buildProfileBlock(stub.baseUrl, STUB_API_KEY, CLI_DIR));

    // The repository's variable, left literal: the worker's shell expands it in each account.
    const setEnvVars = async (envVars: string): Promise<void> => {
      const updated = await request('PATCH', `/api/repositories/${repo.id}`, { envVars });
      if (updated.status !== 200) throw new SmokeSetupError(`setting the repository variables returned ${updated.status}`);
    };
    await setEnvVars('CLAUDE_CONFIG_DIR=$HOME/claude-alt-repo');
    await carryBetweenConfigDirs('the config directory set by the repository', 'TURN-REPO-DIR', repoDirTree, {
      from: '$HOME/claude-alt-repo',
      to: '$HOME/claude-alt-repo',
    });
    await setEnvVars('');

    // The shared account's login profile writes to stderr before every command run as it.
    await must(
      accountB,
      'cat >> "$HOME/.profile"',
      "echo 'smoke: profile line one' >&2\necho 'smoke: profile line two' >&2\n",
    );
    await carryBetweenConfigDirs("the shared account's login profile writes two lines to stderr", 'TURN-NOISY-PROFILE', noisyProfileTree, {
      from: '$HOME/.claude',
      to: '$HOME/.claude',
    });
    await must(accountB, 'cat > "$HOME/.profile"', (touched.get(accountB) ?? '') + buildProfileBlock(stub.baseUrl, STUB_API_KEY, CLI_DIR));

    // =======================================================================
    console.log('==> a conversation switched while the move is being prepared');
    try {
      const tree = await makeWorktree('smoke-carry-switched');
      const trusted = [...new Set([...folders, tree.path].flatMap((f) => [f, realpathSync(f)]))];
      for (const account of [accountA, accountB]) {
        await must(account, 'cat > "$HOME/.claude.json"', buildClaudeConfig(STUB_API_KEY, trusted));
      }
      const session = await createSession(
        {
          type: 'worktree',
          repositoryId: repo.id,
          worktreeId: tree.branch,
          locationPath: tree.path,
          agentId: 'claude-code-builtin',
        },
        { createdBy: userA.id },
      );
      const workerId = session.workers.find((w) => w.type === 'agent')?.id;
      if (!workerId) throw new SmokeSetupError('the session has no agent worker');
      const pid = (): number | undefined => {
        const worker = context.sessionManager.getWorker(session.id, workerId);
        return worker?.type === 'agent' ? worker.pty?.pid : undefined;
      };
      const record = async (): Promise<string | undefined> => {
        const ptyPid = pid();
        if (ptyPid === undefined) return undefined;
        const configDir = path.join(osUserA.homeDir, '.claude');
        const live = await readLiveConversation({ username: accountA, ptyPid, cwd: tree.path, configDir, timeoutMs: 20_000 });
        return live.kind === 'live' ? live.sessionId : undefined;
      };
      const send = async (text: string): Promise<void> => {
        context.sessionManager.writeWorkerInput(session.id, workerId, text);
        await delay(1000);
        context.sessionManager.writeWorkerInput(session.id, workerId, '\r');
      };
      if ((await waitFor(record, 90_000)) === undefined) throw new SmokeSetupError(`no running CLI seen as ${accountA}`);
      await delay(6000);
      const before = api_.requests.length;
      await send('TURN-SWITCHED');
      if (!(await turnRequest(before, ['TURN-SWITCHED'], [])).found) {
        throw new SmokeSetupError("the CLI never sent 'TURN-SWITCHED'");
      }
      await delay(6000);
      const firstId = await record();
      const startPid = pid();
      if (firstId === undefined || startPid === undefined) {
        throw new SmokeSetupError('no conversation id and process to compare the refusal with');
      }

      // Added by the smoke alone: the check between the two reads also switches the conversation.
      const deps = Reflect.get(context.sessionOwnershipConversionService, 'deps') as {
        refuseUnresolvableConversations: (...args: unknown[]) => Promise<void>;
      };
      const refuse = deps.refuseUnresolvableConversations;
      let switched = false;
      deps.refuseUnresolvableConversations = async (...args) => {
        await refuse(...args);
        await send('/clear');
        switched =
          (await waitFor(async () => {
            const id = await record();
            return id !== undefined && id !== firstId ? true : undefined;
          }, 60_000)) === true;
      };
      try {
        const refused = await request('POST', `/api/sessions/${session.id}/convert-to-shared`);
        const body = refused.body as { code?: string; error?: string } | null;
        check(switched, 'control: the conversation was switched between the first read and the pause');
        check(
          refused.status === 409 && body?.code === 'conversion_not_completed' && (body.error ?? '').includes('switched'),
          'a conversation switched after the first read: the conversion is refused',
          { status: refused.status, code: body?.code, error: body?.error },
        );
        check(pid() === startPid, 'and the session was not paused: the same process is still running', { startPid, now: pid() });
      } finally {
        deps.refuseUnresolvableConversations = refuse;
      }
    } catch (err) {
      check(false, 'the switched-conversation part ran to its end', errorText(err));
    }

    // =======================================================================
    console.log('==> a copy whose elevation wrappers alone are killed');
    try {
      const carried = (await must(accountA, `find "$HOME/.claude/projects" -name ${shellQuote(transcript)}`)).trim();
      if (carried === '') throw new SmokeSetupError('the carried transcript was not found to name the project directory');
      await gate.run(() =>
        runCopyGroupChecks({
          accountA,
          accountB,
          from: path.join(osUserA.homeDir, '.claude'),
          to: path.join(osUserB.homeDir, '.claude'),
          projectDirName: path.basename(path.dirname(carried)),
          cwd: terminalTree.path,
          manifestDir: path.join(home, 'copy-check-manifests'),
          run: runOrThrow,
          check,
          observe,
        }),
      );
    } catch (err) {
      check(false, 'the copy-group part ran to its end', errorText(err));
    }

    // =======================================================================
    console.log('==> embedded claude-sdk worker: a turn, convert, resume, another turn');
    try {
      const embedded = await createSession(
        {
          type: 'worktree',
          repositoryId: repo.id,
          worktreeId: embeddedTree.branch,
          locationPath: embeddedTree.path,
          agentId: 'claude-code-builtin',
          embeddedAgentId: CLAUDE_SDK_AGENT_ID,
        },
        { createdBy: userA.id },
      );
      const workerId = embedded.workers.find((w) => w.type === 'embedded-agent')?.id;
      if (!workerId) throw new SmokeSetupError('the embedded session has no embedded worker');
      const events = async (): Promise<Array<{ type?: string; state?: string }>> => {
        const history = await context.sessionManager.getWorkerOutputHistory(embedded.id, workerId);
        return (history?.data ?? '').split('\n').flatMap((line) => {
          try {
            return [JSON.parse(line) as { type?: string; state?: string }];
          } catch {
            return [];
          }
        });
      };
      const subprocessPid = (): number | null => {
        const worker = context.sessionManager.getWorker(embedded.id, workerId);
        return worker?.type === 'embedded-agent' ? (worker.subprocess?.pid ?? null) : null;
      };
      const embeddedTurn = async (text: string) => {
        const seen = (await events()).length;
        const from = api_.requests.length;
        const sent = await context.sessionManager.sendEmbeddedAgentUserMessage(embedded.id, workerId, text);
        if (!sent.ok) throw new SmokeSetupError(`sending '${text}' failed: ${sent.code} ${sent.error}`);
        const idle = await waitFor(async () => {
          const fresh = (await events()).slice(seen);
          const broken = fresh.find((e) => e.type === 'fatal' || e.type === 'turn-error');
          if (broken) throw new SmokeSetupError(`turn '${text}' failed: ${JSON.stringify(broken)}`);
          return fresh.some((e) => e.type === 'state' && e.state === 'idle') ? true : undefined;
        }, 120_000);
        const request_ = await turnRequest(from, [text], [], 5_000);
        if (!idle || !request_.found) throw new SmokeSetupError(`turn '${text}' did not reach the stub and end`);
        return from;
      };

      /** The user of the process at the end of the subprocess's chain, past the elevation wrapper. */
      const subprocessOwner = async (): Promise<string | undefined> => {
        const pid = subprocessPid();
        return pid === null ? undefined : waitForStableOwner(pid, 10_000);
      };

      await context.sessionManager.activateEmbeddedAgentWorker(embedded.id, workerId);
      await embeddedTurn('EMBEDDED-TURN-ONE');
      const ownerBefore = await subprocessOwner();
      check(ownerBefore === accountA, `before conversion the embedded subprocess runs as ${accountA}`, ownerBefore);
      const embeddedSince = api_.requests.length;
      const embeddedConverted = await request('POST', `/api/sessions/${embedded.id}/convert-to-shared`);
      const embeddedOutcome = (embeddedConverted.body as { outcome?: string } | null)?.outcome;
      check(
        embeddedConverted.status === 200 && embeddedOutcome === 'converted',
        'the embedded session converts',
        { status: embeddedConverted.status, outcome: embeddedOutcome },
      );

      // How the completion notice reaches an embedded worker on resume.
      const notice = await turnRequest(embeddedSince, [DIGEST_TAG], [], 60_000);
      observe('A5(c): the worker has a running subprocess after the resume', subprocessPid() !== null);
      observe('A5(c): the completion notice reached the model without any user input', notice.found);
      observe(
        'A5(c): that request carries the pre-conversion turn',
        notice.found && findTurnRequest(api_.requests.slice(embeddedSince), [DIGEST_TAG, 'EMBEDDED-TURN-ONE'], []).found,
      );
      observe('A5(c): event types in the worker log after conversion (last 8)', (await events()).slice(-8).map((e) => e.type));

      if (notice.found) await delay(5000);
      else await context.sessionManager.activateEmbeddedAgentWorker(embedded.id, workerId);
      const secondSince = await embeddedTurn('EMBEDDED-TURN-TWO');
      const ownerAfter = await subprocessOwner();
      check(ownerAfter === accountB, `after conversion the embedded subprocess runs as ${accountB}`, ownerAfter);
      check(
        findTurnRequest(api_.requests.slice(secondSince), ['EMBEDDED-TURN-TWO', 'EMBEDDED-TURN-ONE'], []).found,
        `the embedded worker's next turn, as ${accountB}, carries the turn from before the conversion`,
      );
      observe(
        'A5(c): the completion notice is in the history of that turn',
        findTurnRequest(api_.requests.slice(secondSince), ['EMBEDDED-TURN-TWO', DIGEST_TAG], []).found,
      );
    } catch (err) {
      check(false, 'the embedded claude-sdk part ran to its end', errorText(err));
    }
  } catch (err) {
    console.log(`  FAIL  the smoke could not finish: ${errorText(err)}`);
    console.error(err);
    const interrupted = gate.isClosed();
    await cleanup();
    if (interrupted) return interruptedStatus ?? 130;
    return err instanceof SmokeSetupError && failures.length === 0 && removals.failed.length === 0 ? 2 : 1;
  }

  await cleanup();
  failures.push(...removals.failed.map((failure) => `cleanup of ${failure}`));
  console.log(
    failures.length === 0
      ? 'PASSED: the conversation carried over to the shared account'
      : `FAILED: ${failures.length} assertion(s): ${failures.join('; ')}`,
  );
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(2);
    },
  );
}
