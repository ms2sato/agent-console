#!/usr/bin/env bun
/**
 * Real-host smoke for converting a personal session into a shared-account
 * session (`POST /api/sessions/:id/convert-to-shared`, Issue #2384; spec:
 * docs/design/shared-orchestrator-session.md, "Converting a Personal Session
 * to a Shared Session").
 *
 * Usage:
 *   bun scripts/smoke/check-session-ownership-conversion.ts <account-A-username> <account-B-username>
 *
 *   account A  the owner of the personal session (a PRE-EXISTING OS account)
 *   account B  the repository's bound shared account (a PRE-EXISTING OS account)
 *
 * This smoke creates and removes NO OS account. Run it as the server's SERVICE
 * USER: that is the only user that can switch to both accounts without a
 * password on the reference host. With no arguments it prints a usage line and
 * SKIPS (exit 0).
 *
 * Where it runs: Tier 2, in the verification container's `--smokes` run
 * (`scripts/verify-multiuser-docker.sh --smokes`, as `agentconsole` with account
 * A = alice and account B = shared1), or directly on a host with two
 * pre-existing accounts, as the service user.
 *
 * Group requirement: A and B do NOT share a primary group. The only group all
 * three users (the invoking service user, A and B) have in common is the
 * supplementary group `agent-console-users`, exactly as in production, whose
 * data root is mode 2775 (setgid) with that group. The smoke checks this first
 * (read-only `id -nG <user>` for all three; exit 2 if any is missing) and puts
 * everything A and B must both read or write -- the disposable home AND the
 * scratch root holding the scratch repository -- beneath directories that are
 * mode 2775 with group `agent-console-users`, so what is created below them
 * inherits that group. Nothing relies on a shared primary group.
 *
 * Boots a disposable multi-user `AppContext` (`createTestContext`, in-memory
 * SQLite, an explicitly injected real `MultiUserMode`) with the real `/api`
 * router mounted, and drives everything through that router with
 * `app.request(...)`. Personal sessions are created by account A through the
 * real `createWorktreeWithSession`; each has TERMINAL AGENT workers running a
 * registered plain custom agent. Scenarios (each prints PASS/FAIL with the
 * observed value):
 *
 *   (a) normal path     convert -> the row's owner is B, `initiated_by` is the
 *                       caller (A, replacing a different previous value); both
 *                       workers' rendered commands carry a NEW session id and
 *                       contain neither a bare `-c`, nor `--resume`, nor the
 *                       fresh-start sentinel; exactly one worker's command
 *                       carries the completion message (neither has a transcript,
 *                       so the recipient starts fresh and gets it as its first
 *                       prompt); both PTYs run as B (unprivileged stat of
 *                       /proc/<pid> on the deepest descendant); the artifact
 *                       moved with the session and the artifact URL serves the
 *                       same bytes before and after.
 *   (b) git as B        `git status` runs as B in the converted worktree
 *                       through the real elevation helper. This is the check
 *                       that the `safe.directory` entry the conversion adds is
 *                       enough for git's ownership check, which the design doc
 *                       marks UNVERIFIED. A same-run control proves that the
 *                       same command FAILS ("dubious ownership") before the
 *                       conversion; when the control does not fail the result
 *                       is INCONCLUSIVE (counted as a failure).
 *   (c) rollback        the resume under B is forced to fail (the SECOND PTY
 *                       spawn as B throws) -> ownership is reverted, the
 *                       snapshot is restored (session row, per-worker ids and
 *                       flags, the artifact row and file), the session runs as
 *                       A again resuming the previous conversation ids, and the
 *                       response states that cancelled wakeups were not
 *                       restored (HTTP 500, outcome `rolled-back`).
 *   (d) ordinary resume the conversion's own resume never happens (a simulated
 *                       stop between commit and resume); the session stays
 *                       paused under B; the ordinary resume route then starts
 *                       both workers fresh with new ids, no `-c` / `--resume` /
 *                       sentinel, as in (a).
 *   (e) lost race       two concurrent conversions of one session: (e1) through
 *                       the route on a running session, (e2) through two service
 *                       instances on a paused session so both reach the
 *                       compare-and-set. Exactly one succeeds, the other gets
 *                       the conflict error, and the winner's artifact file
 *                       still serves. In (e2) a barrier holds both racers until
 *                       both snapshotted and a gate holds the winner before its
 *                       resume until the loser settled; the loser's message
 *                       must be the zero-row `another conversion won`, not the
 *                       live-session guard's or the early owner check's.
 *   (f) same account    two different sessions converted to B at the same
 *                       moment: both succeed, although both write B's global
 *                       git config.
 *
 * safe.directory (the one account-side effect): the conversion, and the
 * production worktree creation, add `safe.directory` lines to the accounts'
 * GLOBAL git config. Everything else lives in disposable temp directories.
 *   - FIRST, right after argument validation and before any account is
 *     touched, the smoke prints the exact manual command(s) that would remove
 *     those lines, so an operator has them if the run dies midway. Only local
 *     temp directories have been created at that point (their names are needed
 *     to print path-specific commands); no account has been touched. The
 *     worktree path is not known until the worktree exists (it carries a random
 *     suffix), so the first print carries a pattern scoped to this run's own
 *     disposable home, and the exact per-worktree command is printed again the
 *     moment each worktree exists, before the conversion that adds its entry.
 *   - The INVOKING user is a target too: repository registration runs the
 *     server-side bootstrap, which adds the scratch repository path to the
 *     server process user's own global git config. It is handled like A and B,
 *     except that nothing switches account (a local `git config --global`, read
 *     and removed through `runAsUser` with no username).
 *   - Cleanup (always: try/finally and SIGINT; the SIGINT handler stays
 *     installed until the cleanup ends, a second signal does not skip it, one
 *     target failing does not skip the others) removes ONLY values this smoke
 *     added, each with the value-exact command (`--unset-all` with a regular
 *     expression that is anchored and escaped, so it matches that one value
 *     only), run through the real elevation helper `runAsUser`.
 *   - At the very end a read-only `git config --global --get-all safe.directory`
 *     per account must show no line for this run's paths; any residue FAILS the
 *     run (exit 1) and the manual removal command is printed.
 * Also left behind, as in production: directories the real server code creates
 * in the accounts' homes (`~/.agent-console/prompts`, `.../mcp-tokens`) may
 * remain EMPTY; their per-worker files are removed by the real worker teardown.
 *
 * Q13 recorded proxies (pre-pr-completeness.md). None is inside the chain under
 * test (ownership change, file copy, transaction, rollback, fresh-start
 * resolution, safe.directory bootstrap, real elevated PTY spawn):
 *   1. A plain registered custom agent (`cat # ...`) instead of the real
 *      `claude` CLI. Substituted: what the PTY runs. Outside the chain: the
 *      conversion decides ids, flags and prompts, never the agent binary.
 *      Production-real: the sentinel resolution, template rendering
 *      (`{{conversationId:+--session-id}}`, `--resume`, `{{prompt}}` through a
 *      prompt file written as B) and the elevated spawn. No billing, no login.
 *   2. `MultiUserMode.create(bunPtyProvider, <throwaway in-memory user repo>)`
 *      injected through `createTestContext({ userMode })`. The repository is
 *      only read inside `.login()`, which this smoke never calls; the real
 *      elevated spawn path (`spawnSudoPty`) is untouched. (Without the
 *      injection `createTestContext` defaults to `SingleUserMode` and every PTY
 *      silently runs unelevated.)
 *   3. `ctx.userMode.authenticate` is monkey-patched to return a chosen caller
 *      (a synthetic operator for setup, account A for the conversion). It is the
 *      seam `authMiddleware` already calls; the real `/api` router, its
 *      authorization and the conversion service run unchanged.
 *   4. Choice of the failure seam in (c): `ctx.userMode.spawnPty` is wrapped by
 *      a recorder that DELEGATES to the real implementation and, only while
 *      armed, throws on the second spawn as B. A PTY spawn failure is a
 *      production-real way for the resume under B to fail (it takes the
 *      activation-failure path in the resume continuation, which returns null); the
 *      alternative of failing the second step of the service by stubbing its
 *      resume dependency would bypass exactly the path whose rollback is under
 *      test. The recorder is also how rendered commands are observed (it sees
 *      the `command` handed to the PTY). It changes no behaviour while unarmed.
 *   5. The simulated stop in (d): `sessionManager.resumeSessionAsConversionContinuation`
 *      is replaced, for the duration of one conversion, by a function that never settles, so
 *      the conversion stays suspended after its commit and the session stays
 *      paused under B; it is then restored and the ORDINARY resume route runs.
 *      Substituted: the process stopping between commit and resume. Outside the
 *      chain under test: what the ordinary resume does afterwards is real.
 *   6. B's `safe.directory` entry for the scratch SOURCE repository is added
 *      through the production `bootstrapSafeDirectoryForUser` before the
 *      conversions. In production B already has it from creating shared
 *      worktrees on that repository; the smoke does not create such a session.
 *      It is removed by the same cleanup.
 *   7. The artifact bytes check uses a real artifact (`artifactRepository.create`
 *      writes the real file under the disposable home) read through the real
 *      `GET /api/artifacts/:id` route with `Sec-Fetch-Dest: iframe`. Bookmarks
 *      are NOT covered by this smoke (their move is covered in process).
 *   8. The scratch root and the disposable home live under `os.tmpdir()`, each
 *      built by `createDisposableMultiUserHome(prefix, { group: 'agent-console-users' })`:
 *      mode 2775 (setgid) with that group, verified, so the scratch repository,
 *      the worktrees and everything else created below inherit the group. The
 *      scratch repository's own top directory comes from `mkdtemp` (mode 0700),
 *      so it gets `chmod -R g+rwX` (group only, never world-writable; symbolic
 *      mode, which keeps the inherited setgid bit on directories). This
 *      replaces the earlier assumption of a shared PRIMARY group, which does
 *      not hold. Directories A creates get A's own umask, so they may lack
 *      group write; the smoke only needs group READ of them for B, and the
 *      cleanup removes what is left as the owning account.
 *
 * Exit codes:
 *   0  all assertions passed (or no arguments: skipped)
 *   1  an assertion failed, or safe.directory residue remains
 *   2  bad usage / could not run (bad arguments, the invoking user or an
 *      account not in `agent-console-users`, an account that does not resolve,
 *      an account this user cannot switch to without a password, a
 *      disposable-home setup failure, a setup step that failed)
 *
 * Sync contract: the real `/api` router, `createWorktreeWithSession`,
 * `SessionOwnershipConversionService`, `MultiUserMode` and `runAsUser` are
 * imported, not replicated.
 */

import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import { waitForStableOwner } from './check-shared-account-binding.js';
import type { AppContext } from '../../packages/server/src/app-context.js';
import type { SessionOwnershipConversionService } from '../../packages/server/src/services/session-ownership-conversion-service.js';
import type { PtySpawnRequest } from '../../packages/server/src/services/user-mode.js';

const USAGE =
  'usage: bun scripts/smoke/check-session-ownership-conversion.ts <account-A-username> <account-B-username>';

// ---------------------------------------------------------------------------
// Pure helpers (exported for scripts/smoke/__tests__/check-session-ownership-conversion.test.ts)
// ---------------------------------------------------------------------------

export class UsageError extends Error {}

export type ParsedArgs = { kind: 'skip' } | { kind: 'run'; accountA: string; accountB: string };

const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/** No arguments skips; two valid, different account names run; anything else is a usage error. */
export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (args.length === 0) return { kind: 'skip' };
  for (const arg of args) {
    if (arg.startsWith('--')) throw new UsageError(`unknown flag: ${arg}`);
  }
  if (args.length < 2) throw new UsageError('missing <account-A-username> and/or <account-B-username>');
  if (args.length > 2) throw new UsageError(`unexpected extra argument(s): ${args.slice(2).join(', ')}`);
  const [accountA, accountB] = args;
  for (const [label, name] of [
    ['account A', accountA],
    ['account B', accountB],
  ] as const) {
    if (!ACCOUNT_NAME.test(name)) throw new UsageError(`${label} '${name}' is not a plain OS account name`);
  }
  if (accountA === accountB) throw new UsageError('account A and account B must be different accounts');
  return { kind: 'run', accountA, accountB };
}

/** The one group the invoking user and both accounts have in common (production's data-root group). */
export const SHARED_GROUP = 'agent-console-users';

/** Whether `id -nG <user>` output (space separated group names) lists `group`. */
export function isMemberOfGroup(idGroupsOutput: string, group: string): boolean {
  return idGroupsOutput.split(/\s+/).includes(group);
}

/** Escapes POSIX ERE metacharacters (the dialect git uses for a config value pattern). */
export function escapeEre(value: string): string {
  return value.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
}

/** Single-quotes a string for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** An anchored, escaped pattern that matches exactly `value` and nothing else. */
export function buildValueExactPattern(value: string): string {
  return `^${escapeEre(value)}$`;
}

/**
 * An anchored pattern for the worktrees of ONE disposable home:
 * `<home>/repositories/<anything>/worktrees/wt-NNN-xxxx`. Used only for the
 * first print, before any worktree exists.
 */
export function buildWorktreeScopePattern(home: string): string {
  return `^${escapeEre(home)}/repositories/.+/worktrees/wt-[0-9]{3}-[A-Za-z0-9]{4}$`;
}

/** The command (run AS the account) that removes exactly the lines equal to `value`. */
export function buildSafeDirectoryUnsetCommand(value: string): string {
  return buildUnsetCommandForPattern(buildValueExactPattern(value));
}

export function buildUnsetCommandForPattern(pattern: string): string {
  return `git config --global --unset-all safe.directory ${shellQuote(pattern)}`;
}

/** The same command as an operator types it, switching to the account first. */
export function buildManualRemovalCommand(account: string, command: string): string {
  return `sudo -u ${account} -H ${command}`;
}

/**
 * The lines of an account's `safe.directory` list that belong to this run:
 * a line equal to one of `exactPaths`, or equal to / under one of `scopeDirs`.
 * A path that merely has an exact path as a prefix or substring is NOT a match.
 */
export function findSafeDirectoryResidue(
  lines: readonly string[],
  exactPaths: readonly string[],
  scopeDirs: readonly string[],
): string[] {
  const exact = new Set(exactPaths);
  const found = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (exact.has(line) || scopeDirs.some((dir) => line === dir || line.startsWith(`${dir}/`))) {
      found.add(line);
    }
  }
  return [...found];
}

/**
 * Which guard of the conversion service produced a `session_conversion_conflict`,
 * read from the detail the service appends to the message. Only 'compare-and-set'
 * is the zero-row update; the others reject earlier with the same error code.
 */
export type ConflictSource = 'compare-and-set' | 'live-session-guard' | 'owner-changed' | 'in-progress' | 'other';

export function classifyConversionConflict(message: string): ConflictSource {
  if (message.includes('another conversion won')) return 'compare-and-set';
  if (message.includes('the session was resumed during the conversion')) return 'live-session-guard';
  if (message.includes('the owner changed')) return 'owner-changed';
  if (message.includes('another conversion of this session is in progress')) return 'in-progress';
  return 'other';
}

/**
 * Where this smoke may leave a `safe.directory` line. Account A and B are
 * reached through the elevation helper. The INVOKING user (the server's service
 * user) is not elevated: repository registration writes the scratch path to the
 * server process user's own global git config.
 */
export interface SafeDirectoryTarget {
  label: 'account A' | 'account B' | 'invoking user';
  username: string;
  elevated: boolean;
}

export function buildSafeDirectoryTargets(accountA: string, accountB: string, invokingUser: string): SafeDirectoryTarget[] {
  return [
    { label: 'account A', username: accountA, elevated: true },
    { label: 'account B', username: accountB, elevated: true },
    { label: 'invoking user', username: invokingUser, elevated: false },
  ];
}

/** The manual command for a target: switched to the account for A and B, run as-is for the invoking user. */
export function buildManualRemovalCommandForTarget(target: SafeDirectoryTarget, command: string): string {
  return target.elevated ? buildManualRemovalCommand(target.username, command) : command;
}

/** Anchored, escaped pattern for any value under `root` (this run's scratch root). */
export function buildScratchRootScopePattern(root: string): string {
  return `^${escapeEre(root)}/.+$`;
}

export type GitConfigRead = { ok: true; lines: string[] } | { ok: false; reason: string };

/**
 * Interprets a `git config --global --get-all <key>` run. Only two outcomes are
 * a real answer: exit 0 (the lines) and exit 1 with NOTHING on either stream
 * (git's "key not present", an empty list). A timeout, any other exit code, or
 * exit 1 that wrote anything (an unreadable or invalid config file) is a failed
 * read, never an empty list: reading a failure as "no residue" would let the
 * residue check pass on a config it could not see.
 */
export function interpretGitConfigGetAll(run: {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}): GitConfigRead {
  if (run.timedOut) return { ok: false, reason: 'the read timed out' };
  if (run.exitCode === 0) return { ok: true, lines: parseConfigLines(run.stdout) };
  if (run.exitCode === 1 && run.stdout.trim().length === 0 && run.stderr.trim().length === 0) return { ok: true, lines: [] };
  return { ok: false, reason: `git config exited ${run.exitCode}${run.stderr.trim() ? `: ${run.stderr.trim()}` : ''}` };
}

/**
 * Judges the `stat -c '%a %G'` line of the precreated receipt file: the file
 * must be group-writable and carry the shared group, or a recipient agent running
 * as another account (umask 0022 would otherwise make A's own file 0644) cannot
 * append to it and a valid conversion would fail with nothing received.
 * Returns null when fine, else the reason.
 */
export function assessReceiptFile(statLine: string, group: string): string | null {
  const match = statLine.trim().match(/^([0-7]{3,4}) (\S+)$/);
  if (!match) return `unreadable stat output ${JSON.stringify(statLine)}`;
  const mode = parseInt(match[1], 8);
  if ((mode & 0o020) === 0) return `mode ${match[1]} has no group-write bit`;
  if ((mode & 0o002) !== 0) return `mode ${match[1]} is world-writable (group only is intended)`;
  if (match[2] !== group) return `group is '${match[2]}', expected '${group}' (the scratch root is not setgid with that group)`;
  return null;
}

/** Parses `git config --get-all` stdout into its lines. */
export function parseConfigLines(stdout: string): string[] {
  return stdout.split('\n').filter((l) => l.trim().length > 0);
}

/**
 * Forbidden tokens in a rendered fresh-start command: a bare `-c` (continue
 * the most recent conversation), any `--resume`, and the fresh-start sentinel.
 */
export function findForbiddenFreshStartTokens(command: string, sentinel: string): string[] {
  const found: string[] = [];
  if (/(^|\s)'?-c'?(?=\s|$)/.test(command)) found.push('-c');
  if (/(^|\s)--resume(?=\s|$)/.test(command)) found.push('--resume');
  if (sentinel.length > 0 && command.includes(sentinel)) found.push(sentinel);
  return found;
}

/** The value after `--session-id` / `--resume` in a rendered command, or null. */
export function extractConversationIdArg(command: string, flag: 'session-id' | 'resume'): string | null {
  const match = command.match(new RegExp(`--${flag}\\s+'?([0-9a-fA-F-]{36})'?`));
  return match ? match[1] : null;
}

/** The prompt-file path in a rendered `"$(cat '<path>')"` substitution, or null. */
export function extractPromptFilePath(command: string): string | null {
  const match = command.match(/\$\(cat '([^']+)'\)/) ?? command.match(/\$\(cat ([^\s')]+)\)/);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Run state and output helpers
// ---------------------------------------------------------------------------

class SmokeSetupError extends Error {}

const failures: string[] = [];
let passes = 0;

function observed(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value.length > 300 ? `${value.slice(0, 300)}...` : value);
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text.length > 300 ? `${text.slice(0, 300)}...` : text;
  } catch {
    return String(value);
  }
}

function check(cond: boolean, label: string, seen: unknown): void {
  if (cond) {
    console.log(`  PASS  ${label} (observed: ${observed(seen)})`);
    passes++;
  } else {
    console.error(`  FAIL  ${label} (observed: ${observed(seen)})`);
    failures.push(label);
  }
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number, intervalMs = 200): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return undefined;
}

function variantsOf(p: string): string[] {
  const out = new Set([p]);
  try {
    out.add(realpathSync(p));
  } catch {
    // not created yet / already gone: the literal form is all there is
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// The smoke
// ---------------------------------------------------------------------------

export interface SpawnRecord {
  type: 'agent' | 'terminal';
  username: string;
  command: string | null;
  cwd: string;
}

/** Scenario (c): the nth spawn of a worker as `username` fails. */
export interface SpawnFailPlan {
  username: string;
  failOnNth: number;
  seen: number;
}

/**
 * Records a worker's spawn and applies the failure plan to it. The conversion
 * also spawns a PTY to read each account's Claude config directory; that one is
 * no worker, so it is neither recorded nor counted.
 */
export function noteWorkerSpawn(
  request: PtySpawnRequest,
  isProbe: (request: PtySpawnRequest) => boolean,
  log: SpawnRecord[],
  failPlan: SpawnFailPlan | null,
): void {
  if (isProbe(request)) return;
  log.push({
    type: request.type,
    username: request.username,
    command: request.type === 'agent' ? request.command : null,
    cwd: request.cwd,
  });
  if (failPlan && request.username === failPlan.username) {
    failPlan.seen++;
    if (failPlan.seen === failPlan.failOnNth) {
      throw new Error('smoke: injected PTY spawn failure (scenario c)');
    }
  }
}

async function main(): Promise<number> {
  let parsed: ParsedArgs;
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
    console.log(`SKIP: ${USAGE} (needs two pre-existing OS accounts and passwordless switching; run as the server's service user)`);
    return 0;
  }
  const { accountA, accountB } = parsed;

  // Ad-hoc invocation inherits cwd from the caller; neutralize before any elevated spawn.
  process.chdir('/');

  // Read-only precondition (no account is touched): the invoking user and both
  // accounts must be members of the one group they have in common.
  const whoami = Bun.spawnSync(['id', '-un']);
  const invokingName = whoami.exitCode === 0 ? whoami.stdout.toString().trim() : os.userInfo().username;
  {
    for (const [label, name] of [
      ['the invoking user', invokingName],
      ['account A', accountA],
      ['account B', accountB],
    ] as const) {
      const groups = Bun.spawnSync(['id', '-nG', name]);
      if (groups.exitCode !== 0) {
        console.error(`cannot run: ${label} '${name}' does not resolve (id -nG exit ${groups.exitCode}); this smoke creates no account`);
        return 2;
      }
      if (!isMemberOfGroup(groups.stdout.toString(), SHARED_GROUP)) {
        console.error(
          `cannot run: ${label} '${name}' is not a member of the group '${SHARED_GROUP}' (id -nG: ${groups.stdout.toString().trim()}). ` +
            `The invoking user (the server's service user) and both accounts must all be members of '${SHARED_GROUP}', the only group they have in common.`,
        );
        return 2;
      }
    }
  }

  // Must be set before any module that reads `serverConfig.AUTH_MODE` at load
  // time is evaluated: everything below that needs it is imported dynamically.
  process.env.AUTH_MODE = 'multi-user';

  // Local temp directories only (no account touched yet): their names are
  // needed to print path-specific removal commands.
  // Both are mode 2775 with group `agent-console-users`, so everything below
  // them inherits that group (A and B share no primary group).
  const scratchResult = await createDisposableMultiUserHome('ac-session-conversion-smoke-', { group: SHARED_GROUP });
  if (!scratchResult.ok) {
    console.error(`cannot run: cannot build the setgid '${SHARED_GROUP}' scratch root: ${scratchResult.reason}`);
    return 2;
  }
  const scratchRoot = scratchResult.path;
  const prevUmask = scratchResult.prevUmask; // the umask from before this process changed it
  // The scratch root exists from here on: any failure or throw while acquiring the
  // second directory must release the first and restore the umask.
  let homeResult: Awaited<ReturnType<typeof createDisposableMultiUserHome>>;
  try {
    homeResult = await createDisposableMultiUserHome('ac-session-conversion-smoke-home-', { group: SHARED_GROUP });
  } catch (err) {
    process.umask(prevUmask);
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => {});
    console.error(`cannot run: building the disposable AGENT_CONSOLE_HOME threw: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (!homeResult.ok) {
    process.umask(prevUmask);
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => {});
    console.error(`cannot run: cannot build a disposable AGENT_CONSOLE_HOME satisfying the multi-user data-root 2775 contract with group '${SHARED_GROUP}': ${homeResult.reason}`);
    return 2;
  }
  const home = homeResult.path;
  process.env.AGENT_CONSOLE_HOME = home;

  const scopeDirs = [...new Set([...variantsOf(scratchRoot), ...variantsOf(home)])];
  const exactSafeDirPaths = new Set<string>();
  let accountsTouched = false;

  // ---- FIRST OUTPUT: the manual removal commands, before any account is touched ----
  console.log('==> safe.directory lines this smoke may add, and the manual commands that remove them');
  console.log('    (value-exact: anchored, regex-escaped; each matches only that one value)');
  const targets = buildSafeDirectoryTargets(accountA, accountB, invokingName);
  for (const target of targets) {
    console.log(`  ${target.label} (${target.username}${target.elevated ? '' : '; run locally, no account switch'}):`);
    if (target.elevated) {
      console.log(`    worktrees of this run (pattern scoped to this run's disposable home):`);
      console.log(`      ${buildManualRemovalCommandForTarget(target, buildUnsetCommandForPattern(buildWorktreeScopePattern(home)))}`);
    } else {
      // Repository registration writes the scratch repository path here (server-side bootstrap).
      console.log(`    scratch repositories of this run (pattern scoped to this run's scratch root):`);
      for (const root of variantsOf(scratchRoot)) {
        console.log(`      ${buildManualRemovalCommandForTarget(target, buildUnsetCommandForPattern(buildScratchRootScopePattern(root)))}`);
      }
    }
  }
  console.log('    the source repository path is printed exactly as soon as the scratch repository exists;');
  console.log('    each worktree path is printed exactly as soon as its worktree exists.');
  const printExactRemoval = (what: string, value: string): void => {
    for (const v of variantsOf(value)) {
      exactSafeDirPaths.add(v);
      for (const target of targets) {
        console.log(`    [${what}] [${target.label}] ${buildManualRemovalCommandForTarget(target, buildSafeDirectoryUnsetCommand(v))}`);
      }
    }
  };

  let ctx: AppContext | undefined;
  let shutdownAppContextFn: ((c: AppContext) => Promise<void>) | undefined;
  let runAsUserFn: typeof import('../../packages/server/src/services/privilege-elevation.js').runAsUser | undefined;
  let rmRecursiveAsUserFn: typeof import('../../packages/server/src/services/privilege-elevation.js').rmRecursiveAsUser | undefined;
  const createdSessionIds: string[] = [];
  /** Set when this run made B's Claude directory, which the conversion requires to exist. */
  let madeClaudeDir = false;
  /** Settles once `madeClaudeDir` says what became of that attempt; an interrupted cleanup waits for it. */
  let claudeDirAttempt: Promise<unknown> | undefined;
  let scratchRepoCleanup: (() => Promise<void>) | undefined;

  /** The invoking user is read with `username: null`, the exact path the server's own bootstrap wrote it through (no account switch). */
  const readSafeDirectoryLines = async (target: SafeDirectoryTarget): Promise<GitConfigRead> => {
    if (!runAsUserFn) return { ok: false, reason: 'the elevation helper is not loaded' };
    try {
      const result = await runAsUserFn({
        username: target.elevated ? target.username : null,
        command: 'git config --global --get-all safe.directory',
        cwd: '/',
        timeoutMs: 30_000,
      });
      return interpretGitConfigGetAll(result);
    } catch (err) {
      return { ok: false, reason: `the read threw: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  let cleanupPromise: Promise<string[]> | undefined;
  /** Idempotent. Returns the residue (lines still present, per account). */
  const cleanup = (): Promise<string[]> => {
    cleanupPromise ??= (async () => {
      console.log('==> cleanup');
      process.umask(prevUmask);
      if (ctx) {
        for (const sid of createdSessionIds) {
          try {
            await ctx.sessionManager.deleteSession(sid);
          } catch (err) {
            console.warn(`  cleanup: deleteSession(${sid}) failed (best-effort):`, err);
          }
        }
        try {
          await shutdownAppContextFn?.(ctx);
        } catch (err) {
          console.warn('  cleanup: shutdownAppContext failed (best-effort):', err);
        }
      }

      // Remove ONLY this run's safe.directory values, each by the value-exact command.
      // One target failing (a throw, a failed read, a failed removal) must not skip
      // the others: failures are collected and reported, and the residue check below
      // still runs for every target.
      const residue: string[] = [];
      const removalFailures: string[] = [];
      const touched = accountsTouched && runAsUserFn !== undefined;
      if (touched && runAsUserFn) {
        for (const target of targets) {
          try {
            const before = await readSafeDirectoryLines(target);
            if (!before.ok) {
              console.warn(`  cleanup: could not read ${target.label} ${target.username}'s safe.directory list (${before.reason}); the residue check will report it`);
              continue;
            }
            for (const value of findSafeDirectoryResidue(before.lines, [...exactSafeDirPaths], scopeDirs)) {
              const result = await runAsUserFn({
                username: target.elevated ? target.username : null,
                command: buildSafeDirectoryUnsetCommand(value),
                cwd: '/',
                timeoutMs: 30_000,
              });
              // git exits 5 when nothing matched: nothing left to remove.
              if (result.exitCode !== 0 && result.exitCode !== 5) {
                const msg = `removing ${value} for ${target.label} ${target.username} failed (exit ${result.exitCode}): ${result.stderr.trim()}`;
                console.warn(`  cleanup: ${msg}`);
                removalFailures.push(msg);
              }
            }
          } catch (err) {
            const msg = `${target.label} ${target.username}: cleanup threw: ${err instanceof Error ? err.message : String(err)}`;
            console.warn(`  cleanup: ${msg}`);
            removalFailures.push(msg);
          }
        }
      }

      await claudeDirAttempt?.catch(() => {});
      if (madeClaudeDir && runAsUserFn) {
        // `rmdir`, so that a directory something else has written to stays.
        try {
          const removed = await runAsUserFn({ username: accountB, command: 'rmdir "$HOME/.claude"', cwd: '/', timeoutMs: 30_000 });
          if (removed.exitCode !== 0) {
            const msg = `${accountB}'s ~/.claude, made by this run, was not removed: ${removed.stderr.trim()}`;
            console.warn(`  cleanup: ${msg}`);
            failures.push(msg);
          }
        } catch (err) {
          const msg = `removing ${accountB}'s ~/.claude threw: ${err instanceof Error ? err.message : String(err)}`;
          console.warn(`  cleanup: ${msg}`);
          failures.push(msg);
        }
      }

      // Remove the temp directories: locally first, then as the accounts that own what is left.
      for (const dir of [home, scratchRoot]) {
        if (!dir.startsWith(os.tmpdir()) || !path.basename(dir).startsWith('ac-session-conversion-smoke')) {
          console.warn(`  cleanup: refusing to remove unexpected path ${dir}`);
          continue;
        }
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        for (const account of accountsTouched ? [accountA, accountB] : []) {
          if (!existsSync(dir) || !rmRecursiveAsUserFn) break;
          await rmRecursiveAsUserFn(dir, account, { timeoutMs: 60_000 }).catch((err: unknown) => {
            console.warn(`  cleanup: removing ${dir} as ${account} failed: ${err instanceof Error ? err.message : String(err)}`);
          });
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
        if (existsSync(dir)) console.warn(`  cleanup: could not remove ${dir}; remove it manually`);
      }
      await scratchRepoCleanup?.().catch(() => {});

      // Residue check: read-only (`--get-all`), adds nothing. Runs for every target.
      if (touched) {
        for (const target of targets) {
          const after = await readSafeDirectoryLines(target);
          if (!after.ok) {
            residue.push(`${target.label} ${target.username}: could not read the safe.directory list to verify the cleanup (${after.reason})`);
            continue;
          }
          for (const value of findSafeDirectoryResidue(after.lines, [...exactSafeDirPaths], scopeDirs)) {
            residue.push(`${target.label} ${target.username}: ${value}`);
          }
        }
      }
      for (const failure of removalFailures) residue.push(`cleanup failure: ${failure}`);
      return residue;
    })();
    return cleanupPromise;
  };

  // Installed for the whole run INCLUDING the cleanup: a second signal while the
  // cleanup is running must neither kill the process nor skip the cleanup.
  let interrupted = false;
  const onSigint = (): void => {
    if (interrupted) {
      console.error('\n==> interrupted again: cleanup is already running; waiting for it to finish');
      return;
    }
    interrupted = true;
    console.error('\n==> interrupted (SIGINT): cleaning up');
    void cleanup().then((residue) => {
      for (const r of residue) console.error(`  RESIDUE ${r}`);
      process.exit(130);
    });
  };
  process.on('SIGINT', onSigint);

  let exitCode = 0;
  try {
    const { lookupOsUser } = await import('../../packages/server/src/services/os-user-lookup.js');
    const privilegeElevation = await import('../../packages/server/src/services/privilege-elevation.js');
    runAsUserFn = privilegeElevation.runAsUser;
    rmRecursiveAsUserFn = privilegeElevation.rmRecursiveAsUser;

    // ---- Preconditions: no account is modified by these checks ----
    console.log('==> checking the accounts (read-only)');
    const invokingUsername = invokingName;
    for (const [label, name] of [
      ['account A', accountA],
      ['account B', accountB],
    ] as const) {
      if (name === invokingUsername) {
        throw new SmokeSetupError(
          `${label} '${name}' is the invoking user ('${invokingUsername}'); nothing would be elevated. Run as the server's service user with two OTHER accounts.`,
        );
      }
    }
    const osUserA = await lookupOsUser(accountA);
    if (!osUserA) throw new SmokeSetupError(`account A '${accountA}' does not exist on this host (lookupOsUser found nothing); this smoke creates no account`);
    const osUserB = await lookupOsUser(accountB);
    if (!osUserB) throw new SmokeSetupError(`account B '${accountB}' does not exist on this host (lookupOsUser found nothing); this smoke creates no account`);
    for (const name of [accountA, accountB]) {
      const probe = await privilegeElevation.runAsUser({ username: name, command: 'id -un', cwd: '/', timeoutMs: 20_000 });
      if (probe.exitCode !== 0 || probe.stdout.trim() !== name) {
        throw new SmokeSetupError(
          `the invoking user '${invokingUsername}' cannot switch to '${name}' without a password (exit ${probe.exitCode}, timedOut=${probe.timedOut}, stdout=${observed(probe.stdout.trim())}, stderr=${observed(probe.stderr.trim())}). ` +
            "The invoking user must be the server's service user, the only user that can switch accounts without a password on the reference host.",
        );
      }
    }
    console.log(`  account A: ${accountA} (uid=${osUserA.uid}); account B: ${accountB} (uid=${osUserB.uid}); invoking user: ${invokingUsername}`);
    accountsTouched = true; // from here on an account may be modified: the cleanup removes and verifies

    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    shutdownAppContextFn = shutdownAppContext;
    const { api } = await import('../../packages/server/src/routes/api.js');
    const { onApiError } = await import('../../packages/server/src/lib/error-handler.js');
    const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');
    const { MultiUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
    const { FRESH_START_SDK_SESSION_ID } = await import('../../packages/server/src/services/startup-intent.js');
    const { composeConversionCompleteMessage } = await import('../../packages/server/src/services/conversion-prompts.js');
    const { SessionOwnershipConversionService: ConversionServiceClass } = await import(
      '../../packages/server/src/services/session-ownership-conversion-service.js'
    );
    const { getArtifactFilePath } = await import('../../packages/server/src/lib/config.js');
    const { readArtifactFile } = await import('../../packages/server/src/lib/artifact-storage.js');
    const { isConfigDirProbe } = await import('../../packages/server/src/services/claude-config-dir.js');
    const serverSrcDir = path.join(import.meta.dir, '../../packages/server/src');
    const honoEntryPath = Bun.resolveSync('hono', serverSrcDir);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { Hono } = (await import(honoEntryPath)) as { Hono: new () => any };

    // Real MultiUserMode with a throwaway user repository (recorded proxy 2).
    const multiUserModeUserRepoDb = await createDatabaseForTest();
    const multiUserMode = await MultiUserMode.create(bunPtyProvider, new SqliteUserRepository(multiUserModeUserRepoDb));
    const context = await createTestContext({ userMode: multiUserMode });
    ctx = context;

    // ---- Seams: caller identity (proxy 3), spawn recorder + failure plan (proxy 4) ----
    const operator = await context.userRepository.upsertByOsUid(-1, 'smoke-operator', '/nonexistent/smoke-operator');
    const userA = await context.userRepository.upsertByOsUid(osUserA.uid, accountA, osUserA.homeDir);
    const userB = await context.userRepository.upsertByOsUid(osUserB.uid, accountB, osUserB.homeDir);
    let currentCaller = operator;
    context.userMode.authenticate = () => currentCaller;

    const spawnLog: SpawnRecord[] = [];
    let failPlan: SpawnFailPlan | null = null;
    const realSpawnPty = context.userMode.spawnPty.bind(context.userMode);
    context.userMode.spawnPty = (request) => {
      noteWorkerSpawn(request, isConfigDirProbe, spawnLog, failPlan);
      return realSpawnPty(request);
    };

    const app = new Hono();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use('*', async (c: any, next: any) => {
      c.set('appContext', context);
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);

    const jsonPost = (url: string, body?: unknown): Promise<Response> =>
      app.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // ---- Scratch repository, shared account B bound to it (A is NOT a shared account) ----
    console.log('==> creating the scratch repository, registering account B as the shared account bound to it');
    const scratch = await createScratchGitRepo({ parentDir: path.join(scratchRoot, 'repo'), name: 'r-' });
    scratchRepoCleanup = () => scratch.cleanup();
    // `mkdtemp` made the repository's top directory 0700 (group inherited from
    // the setgid scratch root); open it to the group only, never to others.
    Bun.spawnSync(['chmod', '-R', 'g+rwX', scratch.dir]);
    const scratchSt = Bun.spawnSync(['stat', '-c', '%a %G', scratch.dir]).stdout.toString().trim();
    console.log(`  scratch repository mode/group: ${scratchSt} (expected group ${SHARED_GROUP})`);
    if (!scratchSt.endsWith(` ${SHARED_GROUP}`)) {
      throw new SmokeSetupError(`the scratch repository did not inherit group '${SHARED_GROUP}' (stat: ${scratchSt}); the scratch root is not setgid with that group`);
    }
    printExactRemoval('source repository', scratch.dir);
    const regRepo = await jsonPost('/api/repositories', { path: scratch.dir });
    const regBody = (await regRepo.json()) as { repository?: { id: string; path: string } };
    if (regRepo.status !== 201 || !regBody.repository) {
      throw new SmokeSetupError(`POST /api/repositories returned ${regRepo.status}: ${JSON.stringify(regBody)}`);
    }
    const repo = regBody.repository;
    printExactRemoval('source repository (registered form)', repo.path);
    const regShared = await jsonPost('/api/shared-accounts', { username: accountB });
    if (regShared.status !== 201) throw new SmokeSetupError(`POST /api/shared-accounts returned ${regShared.status}: ${await regShared.text()}`);
    const bind = await app.request(`/api/repositories/${repo.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sharedAccountUsername: accountB }),
    });
    if (bind.status !== 200) throw new SmokeSetupError(`PATCH /api/repositories/:id returned ${bind.status}: ${await bind.text()}`);

    const attempt = runAsUserFn({
      username: accountB,
      command: 'if [ ! -e "$HOME/.claude" ]; then mkdir -m 700 "$HOME/.claude" && echo AC_MADE; fi',
      cwd: '/',
      timeoutMs: 30_000,
    }).then((result) => {
      madeClaudeDir = result.stdout.includes('AC_MADE');
      return result;
    });
    claudeDirAttempt = attempt;
    const madeDir = await attempt;
    if (madeDir.exitCode !== 0) throw new SmokeSetupError(`${accountB}'s ~/.claude could not be created: ${madeDir.stderr.trim()}`);

    // Recorded proxy 6: B already trusts the SOURCE repository, as it does in production.
    await context.worktreeService.bootstrapSafeDirectoryForUser(accountB, repo.path);

    // Plain custom agent (recorded proxy 1). The templates make the session id observable.
    // The agent CONSUMES the prompt it is given: the wrapper script appends its
    // first argument (the rendered prompt) to a file in the scratch root, then
    // execs `cat`. A script FILE, not `sh -c`, so the rendered command carries no
    // `-c` token (checked as forbidden for a fresh start) and no `$` reaches the
    // elevation argv. The check reads what the process under B actually received.
    const receivedPath = path.join(scratchRoot, 'received-prompts.txt');
    const wrapperPath = path.join(scratchRoot, 'consume-prompt.sh');
    await writeFile(
      wrapperPath,
      `#!/bin/sh\nprintf 'RECEIVED-BEGIN\\n%s\\nRECEIVED-END\\n' "$1" >> ${shellQuote(receivedPath)}\nexec cat\n`,
    );
    await chmod(wrapperPath, 0o755);
    // Precreated BEFORE any session exists, group-writable by an explicit chmod
    // (umask-proof: with umask 0022 the file the recipient would create as A is
    // 0644 and B could not append). Group agent-console-users comes from setgid.
    await writeFile(receivedPath, '');
    await chmod(receivedPath, 0o664);
    const receiptStat = Bun.spawnSync(['stat', '-c', '%a %G', receivedPath]).stdout.toString().trim();
    const receiptProblem = assessReceiptFile(receiptStat, SHARED_GROUP);
    console.log(`  receipt file mode/group: ${receiptStat}`);
    if (receiptProblem !== null) throw new SmokeSetupError(`the receipt file is not appendable by the recipient account: ${receiptProblem}`);
    const customAgent = await context.agentManager.registerAgent({
      name: 'Smoke conversion cat agent',
      commandTemplate: `sh ${shellQuote(wrapperPath)} {{prompt}} # {{conversationId:+--session-id}}`,
      continueTemplate: 'cat # {{conversationId:+--resume}}{{continueFallback}}',
    });

    // ---- Scenario helpers ----
    interface PersonalSession {
      sessionId: string;
      worktreePath: string;
      /** Agent worker ids in creation order. */
      workerIds: string[];
    }

    const getAgentPid = (sessionId: string, workerId: string): number | undefined => {
      const worker = context.sessionManager.getWorker(sessionId, workerId);
      return worker && worker.type === 'agent' && worker.pty ? worker.pty.pid : undefined;
    };
    const waitForPtys = async (s: PersonalSession): Promise<boolean> => {
      for (const id of s.workerIds) {
        const pid = await waitFor(() => getAgentPid(s.sessionId, id), 30_000);
        if (pid === undefined) return false;
      }
      return true;
    };
    const ownersOf = async (s: PersonalSession): Promise<Array<string | undefined>> => {
      const owners: Array<string | undefined> = [];
      for (const id of s.workerIds) {
        const pid = getAgentPid(s.sessionId, id);
        owners.push(pid === undefined ? undefined : await waitForStableOwner(pid, 10_000));
      }
      return owners;
    };

    const createPersonalSession = async (label: string, agentWorkers: number): Promise<PersonalSession> => {
      currentCaller = userA;
      const result = await createWorktreeWithSession(
        {
          repoPath: repo.path,
          repoId: repo.id,
          branch: `smoke-conv-${label}`,
          baseBranch: 'main',
          useRemote: false,
          agentId: customAgent.id,
          autoStartSession: true,
          // A previous `initiated_by` that is NOT the converting user, so the change is observable.
          context: { createdBy: userA.id, initiatedBy: operator.id },
          requestUsername: accountA,
        },
        context.sessionManager,
        context.worktreeService,
      );
      if (!result.success || !result.worktree || !result.session) {
        throw new SmokeSetupError(`creating the personal session '${label}' as ${accountA} failed: ${result.error}`);
      }
      createdSessionIds.push(result.session.id);
      printExactRemoval(`worktree of '${label}'`, result.worktree.path);
      const first = result.session.workers.find((w) => w.type === 'agent');
      if (!first) throw new SmokeSetupError(`session '${label}' has no agent worker`);
      const workerIds = [first.id];
      for (let i = 1; i < agentWorkers; i++) {
        const res = await jsonPost(`/api/sessions/${result.session.id}/workers`, { type: 'agent', agentId: customAgent.id });
        const text = await res.text();
        if (res.status !== 201) throw new SmokeSetupError(`adding agent worker ${i + 1} to '${label}' returned ${res.status}: ${text}`);
        workerIds.push((JSON.parse(text) as { worker: { id: string } }).worker.id);
      }
      const session: PersonalSession = { sessionId: result.session.id, worktreePath: result.worktree.path, workerIds };
      if (!(await waitForPtys(session))) {
        throw new SmokeSetupError(`the agent PTYs of '${label}' never activated within 30s (elevation as ${accountA} most likely failed)`);
      }
      if (spawnLog.length === 0) {
        throw new SmokeSetupError('the spawnPty recorder observed no spawn: it is not the seam WorkerManager uses');
      }
      return session;
    };

    const createArtifact = async (s: PersonalSession, label: string) => {
      const content = `<!doctype html><title>${label}</title><p>nonce ${crypto.randomUUID()}</p>\n`;
      const record = await context.artifactRepository.create({
        id: crypto.randomUUID(),
        userId: userA.id,
        title: `smoke artifact ${label}`,
        content,
        sourceSessionId: s.sessionId,
      });
      return { id: record.id, content };
    };
    const serveArtifact = async (id: string): Promise<{ status: number; body: string }> => {
      const res = await app.request(`/api/artifacts/${id}`, { headers: { 'Sec-Fetch-Dest': 'iframe' } });
      return { status: res.status, body: await res.text() };
    };

    const readSession = (id: string) =>
      context.db
        .selectFrom('sessions')
        .where('id', '=', id)
        .select(['created_by', 'initiated_by', 'initial_prompt', 'initial_prompt_delivered'])
        .executeTakeFirst();
    const readWorkers = async (s: PersonalSession) => {
      const rows = await context.db
        .selectFrom('workers')
        .where('session_id', '=', s.sessionId)
        .where('type', '=', 'agent')
        .select(['id', 'sdk_session_id', 'deliver_initial_prompt_on_activation'])
        .execute();
      return s.workerIds.map((id) => rows.find((r) => r.id === id));
    };
    const waitForPersistedIds = async (s: PersonalSession): Promise<Array<string | null>> => {
      const rows = await waitFor(async () => {
        const r = await readWorkers(s);
        return r.every((w) => w && w.sdk_session_id !== null) ? r : undefined;
      }, 15_000);
      return (rows ?? (await readWorkers(s))).map((w) => w?.sdk_session_id ?? null);
    };

    const convert = (sessionId: string): Promise<Response> => {
      currentCaller = userA;
      return jsonPost(`/api/sessions/${sessionId}/convert-to-shared`);
    };

    /** Checks the rendered commands of the agent spawns as B since `mark`. Returns them. */
    const checkFreshStartSpawns = (label: string, mark: number, workerCount: number, preIds: Array<string | null>): SpawnRecord[] => {
      const spawns = spawnLog.slice(mark).filter((r) => r.type === 'agent' && r.username === accountB);
      check(spawns.length === workerCount, `${label}: ${workerCount} agent PTY spawn(s) as B since the conversion`, spawns.length);
      const ids = spawns.map((r) => extractConversationIdArg(r.command ?? '', 'session-id'));
      check(
        ids.every((id) => id !== null) && new Set(ids).size === ids.length,
        `${label}: every rendered command carries its own --session-id`,
        ids,
      );
      check(
        ids.every((id) => id !== null && !preIds.includes(id)),
        `${label}: the session ids are NEW (none equals a pre-conversion id)`,
        { now: ids, before: preIds },
      );
      for (const r of spawns) {
        const forbidden = findForbiddenFreshStartTokens(r.command ?? '', FRESH_START_SDK_SESSION_ID);
        check(forbidden.length === 0, `${label}: command has no bare -c, no --resume, no fresh-start sentinel`, { forbidden, command: r.command });
      }
      const withPrompt = spawns.filter((r) => extractPromptFilePath(r.command ?? '') !== null);
      check(withPrompt.length === 1, `${label}: exactly one worker's command carries the completion message prompt`, withPrompt.length);
      return spawns;
    };

    const completionMessage = composeConversionCompleteMessage(accountB);

    const gitStatusAs = (account: string, cwd: string) =>
      privilegeElevation.runAsUser({ username: account, command: 'git status --porcelain', cwd, timeoutMs: 60_000 });

    // =====================================================================
    // (a) normal path, with (b) git as B
    // =====================================================================
    console.log('\n==> (a)/(b) normal path: two terminal agent workers, convert, git as B');
    {
      const s = await createPersonalSession('a', 2);
      const artifact = await createArtifact(s, 'a');
      const preIds = await waitForPersistedIds(s);
      const preOwners = await ownersOf(s);
      check(preOwners.every((o) => o === accountA), 'control: before the conversion both PTYs run as account A', preOwners);
      const servedBefore = await serveArtifact(artifact.id);
      check(servedBefore.status === 200 && servedBefore.body === artifact.content, 'artifact URL serves the original bytes before the conversion', servedBefore.status);

      const gitBefore = await gitStatusAs(accountB, s.worktreePath);
      if (gitBefore.exitCode !== 0 && /dubious ownership/i.test(gitBefore.stderr)) {
        check(true, '(b) control: before the conversion `git status` as B fails with "dubious ownership"', gitBefore.stderr.trim());
      } else {
        check(
          false,
          '(b) INCONCLUSIVE: the control did not fail with "dubious ownership" before the conversion, so a later pass would prove nothing',
          { exitCode: gitBefore.exitCode, stderr: gitBefore.stderr.trim() },
        );
      }

      const mark = spawnLog.length;
      const res = await convert(s.sessionId);
      const body = (await res.json()) as Record<string, unknown>;
      check(res.status === 200 && body.outcome === 'converted', 'POST convert-to-shared returns 200 / outcome converted', { status: res.status, outcome: body.outcome, message: body.message });
      check(body.cancelledWakeupsRestored === false, 'response states cancelled wakeups are not restored', body.cancelledWakeupsRestored);
      check(body.handoffWorkerId === s.workerIds[0], 'the handoff recipient is the first-created agent worker', body.handoffWorkerId);

      const row = await readSession(s.sessionId);
      check(row?.created_by === userB.id, 'session row: created_by is account B', row?.created_by);
      check(row?.initiated_by === userA.id, 'session row: initiated_by is the converting caller (changed from the previous value)', row?.initiated_by);
      const live = context.sessionManager.getSession(s.sessionId);
      check(live !== undefined && live.createdBy === userB.id, 'the session is running and owned by B in memory', live?.createdBy);

      const spawns = checkFreshStartSpawns('(a)', mark, 2, preIds);
      const postIds = await waitForPersistedIds(s);
      check(
        postIds.every((id) => id !== null && id !== FRESH_START_SDK_SESSION_ID && !preIds.includes(id)),
        '(a) persisted sdk_session_id values are real new ids (not the sentinel, not the old ids)',
        { postIds, preIds },
      );
      const workerRows = await readWorkers(s);
      check(
        workerRows[0]?.deliver_initial_prompt_on_activation === 1 && workerRows[1]?.deliver_initial_prompt_on_activation === 0,
        'deliver_initial_prompt_on_activation: 1 for the recipient, 0 for the other worker',
        workerRows.map((w) => w?.deliver_initial_prompt_on_activation),
      );

      const withPrompt = spawns.find((r) => extractPromptFilePath(r.command ?? '') !== null);
      const promptPath = withPrompt ? extractPromptFilePath(withPrompt.command ?? '') : null;
      if (promptPath) {
        const read = await privilegeElevation.runAsUser({ username: accountB, command: `cat ${shellQuote(promptPath)}`, cwd: '/', timeoutMs: 30_000 });
        check(
          read.exitCode === 0 && read.stdout.includes(completionMessage),
          "the recipient's prompt file (written as B) holds the completion message",
          { exitCode: read.exitCode, head: read.stdout.slice(0, 80) },
        );
        check(promptPath.includes(s.workerIds[0]), "the prompt file belongs to the first-created worker", promptPath);
        // Delivery, observed at the receiving process: the agent (running as B) read the prompt.
        const received = await waitFor(async () => {
          const r = await privilegeElevation.runAsUser({ username: accountB, command: `cat ${shellQuote(receivedPath)}`, cwd: '/', timeoutMs: 30_000 });
          return r.exitCode === 0 && r.stdout.includes(completionMessage) ? r.stdout : undefined;
        }, 30_000);
        const receivedCount = typeof received === 'string' ? received.split(completionMessage).length - 1 : 0;
        check(receivedCount === 1, 'the agent process under B received the completion message exactly once (it read the prompt it was given)', { receivedCount });
      } else {
        check(false, 'a prompt file path could be read from the recipient command', withPrompt?.command);
      }
      const delivered = await waitFor(async () => ((await readSession(s.sessionId))?.initial_prompt_delivered === 1 ? true : undefined), 20_000);
      check(delivered === true, 'initial_prompt_delivered becomes 1 after the single injection', (await readSession(s.sessionId))?.initial_prompt_delivered);

      const ptyUp = await waitForPtys(s);
      const postOwners = ptyUp ? await ownersOf(s) : [];
      check(ptyUp && postOwners.length === 2 && postOwners.every((o) => o === accountB), 'both PTYs run as account B (descendant owner via stat /proc/<pid>)', postOwners);

      const artifactRow = await context.artifactRepository.findById(artifact.id);
      check(artifactRow?.userId === userB.id, 'the artifact row moved to B', artifactRow?.userId);
      const servedAfter = await serveArtifact(artifact.id);
      check(servedAfter.status === 200 && servedAfter.body === artifact.content, 'artifact URL serves the SAME bytes after the conversion', servedAfter.status);
      const oldGone = await waitFor(async () => ((await readArtifactFile(userA.id, artifact.id)) === null ? true : undefined), 5_000);
      check(oldGone === true && existsSync(getArtifactFilePath(userB.id, artifact.id)), "the previous owner's copy is deleted and B's copy exists", {
        oldGone,
        bExists: existsSync(getArtifactFilePath(userB.id, artifact.id)),
      });

      const gitAfter = await gitStatusAs(accountB, s.worktreePath);
      check(gitAfter.exitCode === 0, '(b) `git status` as B in the converted worktree succeeds (safe.directory is enough)', {
        exitCode: gitAfter.exitCode,
        stderr: gitAfter.stderr.trim(),
      });
    }

    // =====================================================================
    // (c) rollback
    // =====================================================================
    console.log('\n==> (c) rollback: the resume under B fails on its second PTY spawn');
    {
      const s = await createPersonalSession('c', 2);
      const artifact = await createArtifact(s, 'c');
      const preIds = await waitForPersistedIds(s);
      const preSession = await readSession(s.sessionId);
      const preWorkers = (await readWorkers(s)).map((w) => ({ id: w?.id, sdk: w?.sdk_session_id, deliver: w?.deliver_initial_prompt_on_activation }));
      const mark = spawnLog.length;
      failPlan = { username: accountB, failOnNth: 2, seen: 0 };
      const res = await convert(s.sessionId);
      const injected = failPlan.seen;
      failPlan = null;
      const body = (await res.json()) as Record<string, unknown>;
      check(injected >= 2, 'the failure was injected: at least two PTY spawns as B were attempted', injected);
      check(res.status === 500 && body.outcome === 'rolled-back', 'response is HTTP 500 / outcome rolled-back', { status: res.status, outcome: body.outcome, message: body.message });
      check(
        typeof body.message === 'string' && body.message.includes('Cancelled conditional wakeups were not restored'),
        'response states that cancelled wakeups were not restored',
        body.message,
      );
      check(body.cancelledWakeupsRestored === false, 'cancelledWakeupsRestored is false', body.cancelledWakeupsRestored);

      const row = await readSession(s.sessionId);
      check(
        row?.created_by === preSession?.created_by &&
          row?.initiated_by === preSession?.initiated_by &&
          row?.initial_prompt === preSession?.initial_prompt &&
          row?.initial_prompt_delivered === preSession?.initial_prompt_delivered,
        'session row restored exactly (created_by, initiated_by, initial_prompt, initial_prompt_delivered)',
        { before: preSession, after: row },
      );
      const postWorkers = (await readWorkers(s)).map((w) => ({ id: w?.id, sdk: w?.sdk_session_id, deliver: w?.deliver_initial_prompt_on_activation }));
      check(JSON.stringify(postWorkers) === JSON.stringify(preWorkers), 'per-worker sdk_session_id and deliver flag restored exactly', { before: preWorkers, after: postWorkers });
      const artifactRow = await context.artifactRepository.findById(artifact.id);
      check(artifactRow?.userId === userA.id, 'the artifact row is back with A', artifactRow?.userId);
      const aBytes = await readArtifactFile(userA.id, artifact.id);
      const bBytes = await readArtifactFile(userB.id, artifact.id);
      check(aBytes === artifact.content && bBytes === null, "the artifact file is at A's path with the original bytes and B's copy is gone", { aOk: aBytes === artifact.content, bBytes: bBytes === null });
      const served = await serveArtifact(artifact.id);
      check(served.status === 200 && served.body === artifact.content, 'artifact URL serves the original bytes after the rollback', served.status);

      const live = context.sessionManager.getSession(s.sessionId);
      check(live !== undefined && live.createdBy === userA.id, 'the session runs again, owned by A', live?.createdBy);
      const resumedAsA = spawnLog.slice(mark).filter((r) => r.type === 'agent' && r.username === accountA);
      const resumeIds = resumedAsA.map((r) => extractConversationIdArg(r.command ?? '', 'resume'));
      check(
        resumedAsA.length === 2 &&
          new Set(preIds).size === 2 &&
          JSON.stringify([...resumeIds].sort()) === JSON.stringify([...preIds].sort()),
        "each of A's two agents resumed ITS OWN previous conversation (the two --resume ids equal the two pre-conversion ids, one each)",
        { resumeIds, preIds },
      );
      const ptyUp = await waitForPtys(s);
      const owners = ptyUp ? await ownersOf(s) : [];
      check(ptyUp && owners.length === 2 && owners.every((o) => o === accountA), 'both PTYs run as account A again', owners);
    }

    // =====================================================================
    // (d) ordinary resume after a simulated stop between commit and resume
    // =====================================================================
    console.log('\n==> (d) ordinary resume after a simulated stop between commit and resume');
    {
      const s = await createPersonalSession('d', 2);
      const preIds = await waitForPersistedIds(s);
      const realResume = context.sessionManager.resumeSessionAsConversionContinuation.bind(context.sessionManager);
      let suspended = false;
      context.sessionManager.resumeSessionAsConversionContinuation = (async () => {
        suspended = true;
        return new Promise<never>(() => {}); // never settles: the conversion's own resume never happens
      }) as typeof context.sessionManager.resumeSessionAsConversionContinuation;
      const mark = spawnLog.length;
      void convert(s.sessionId).catch(() => {}); // intentionally never awaited
      const reached = await waitFor(() => (suspended ? true : undefined), 60_000);
      context.sessionManager.resumeSessionAsConversionContinuation = realResume;
      // While the conversion holds the lock, an ordinary resume is refused.
      currentCaller = userA;
      const refused = await jsonPost(`/api/sessions/${s.sessionId}/resume`);
      check(refused.status !== 200, '(d) an ordinary resume is refused while the conversion holds the lock', refused.status);
      check(
        context.sessionManager.getSession(s.sessionId) === undefined && spawnLog.length === mark,
        '(d) the refused resume loaded no session and started no PTY',
        spawnLog.length - mark,
      );
      // The shared session-lifecycle lock (PR #2401) that convert() acquired
      // for this call is never released by it: convert()'s own finally only
      // runs after run() returns, and run() is stuck forever on the
      // never-settling resume above. In production this scenario is a real
      // process restart, and the lock lives in memory only -- a restart
      // clears it along with everything else the process held, so a fresh
      // process starts with no lock for this session. Release it here to
      // model that. Nothing else the conversion touched before this point
      // (the pause, the commit, the artifact copies, the wakeup deletion) is
      // in-memory-only state a restart would clear -- all of it is already
      // durable (DB rows, files) by the time run() reaches the resume step.
      context.sessionManager.releaseSessionLifecycleLock(s.sessionId);
      check(reached === true, 'the conversion committed and is suspended at its own resume', reached);
      const row = await readSession(s.sessionId);
      check(row?.created_by === userB.id, 'the committed row is owned by B', row?.created_by);
      check(context.sessionManager.getSession(s.sessionId) === undefined, 'the session is paused (not in memory) under B', 'paused');
      check(spawnLog.slice(mark).filter((r) => r.type === 'agent' && r.username === accountB).length === 0, 'no PTY has been started as B yet', 0);

      const resume = await jsonPost(`/api/sessions/${s.sessionId}/resume`);
      check(resume.status === 200, 'the ordinary resume route returns 200', resume.status);
      checkFreshStartSpawns('(d)', mark, 2, preIds);
      const ptyUp = await waitForPtys(s);
      const owners = ptyUp ? await ownersOf(s) : [];
      check(ptyUp && owners.length === 2 && owners.every((o) => o === accountB), '(d) both PTYs run as account B', owners);
    }

    // =====================================================================
    // (e) lost race
    // =====================================================================
    const isConflict = (err: unknown): boolean =>
      err instanceof Error && 'code' in err && (err as { code?: unknown }).code === 'session_conversion_conflict';
    const checkWinnerArtifact = async (label: string, artifact: { id: string; content: string }): Promise<void> => {
      const served = await serveArtifact(artifact.id);
      check(served.status === 200 && served.body === artifact.content, `${label}: the winner's artifact URL still serves the same bytes`, served.status);
      const bBytes = await readArtifactFile(userB.id, artifact.id);
      check(bBytes === artifact.content, `${label}: the artifact file at B's path survives with the original bytes`, bBytes === null ? null : 'present');
      const row = await context.artifactRepository.findById(artifact.id);
      check(row?.userId === userB.id, `${label}: the artifact row belongs to B`, row?.userId);
    };

    console.log('\n==> (e1) lost race through the route on a running session');
    {
      const s = await createPersonalSession('e1', 1);
      const artifact = await createArtifact(s, 'e1');
      currentCaller = userA;
      const results = await Promise.all([convert(s.sessionId), convert(s.sessionId)]);
      const statuses = results.map((r) => r.status).sort();
      const bodies = await Promise.all(results.map((r) => r.json() as Promise<Record<string, unknown>>));
      check(
        statuses[0] === 200 && statuses[1] === 409,
        'exactly one request succeeds (200) and the other gets the conflict error (409)',
        { statuses, outcomes: bodies.map((b) => b.outcome ?? b.error) },
      );
      const owned = await waitFor(() => (context.sessionManager.getSession(s.sessionId)?.createdBy === userB.id ? true : undefined), 30_000);
      check(owned === true, 'the session ends up running under B', owned);
      await checkWinnerArtifact('(e1)', artifact);
    }

    console.log('\n==> (e2) lost race at the compare-and-set: two service instances on a paused session');
    {
      const s = await createPersonalSession('e2', 1);
      const artifact = await createArtifact(s, 'e2');
      const paused = await context.sessionManager.pauseSession(s.sessionId, 'user');
      check(paused.paused === true, 'the session is paused first, so both racers skip the pause and reach the compare-and-set', paused.paused);
      // Two gates make the loser's conflict provably the zero-row compare-and-set:
      //  1. A barrier on `bootstrapSafeDirectory` (called after the snapshot,
      //     before the commit) holds both racers until BOTH have snapshotted, so
      //     neither can fail early with "the owner changed".
      //  2. A gate on `resumeSession` holds the winner's resume until the loser
      //     has settled, so the live-session guard in the commit (which throws
      //     the same error code with a different message) cannot be what rejects it.
      const baseDeps = Reflect.get(context.sessionOwnershipConversionService, 'deps');
      let reachedBarrier = 0;
      let openBarrier: () => void = () => {};
      const barrier = new Promise<void>((resolve) => {
        openBarrier = resolve;
      });
      let openResumeGate: () => void = () => {};
      const resumeGate = new Promise<void>((resolve) => {
        openResumeGate = resolve;
      });
      const gatedDeps = {
        ...baseDeps,
        bootstrapSafeDirectory: async (username: string, dir: string) => {
          reachedBarrier++;
          if (reachedBarrier >= 2) openBarrier();
          await barrier;
          return baseDeps.bootstrapSafeDirectory(username, dir);
        },
        resumeSession: async (sessionId: string) => {
          await resumeGate;
          return baseDeps.resumeSession(sessionId);
        },
        // Both instances share this one `gatedDeps` object, so without this
        // override they'd also share the real shared session-lifecycle lock.
        // Since PR #2401 added that lock to `convert()`, the second instance
        // to call `convert()` would be rejected by the lock itself,
        // synchronously, before it ever reaches `bootstrapSafeDirectory` --
        // so it would never reach the barrier above, `reachedBarrier` would
        // never hit 2, and the whole scenario would hang waiting on it. This
        // scenario exists specifically to prove the DB-level compare-and-set
        // alone decides the winner, independent of the lock, so the lock is
        // bypassed here rather than left to referee the race.
        acquireLifecycleLock: (): boolean => true,
        releaseLifecycleLock: (): void => {},
      };
      const first: SessionOwnershipConversionService = new ConversionServiceClass(gatedDeps);
      const second: SessionOwnershipConversionService = new ConversionServiceClass(gatedDeps);
      const caller = { id: userA.id, username: accountA };
      const outcomes: Array<{ status: 'fulfilled'; value: { outcome: string } } | { status: 'rejected'; reason: unknown }> = [];
      const racers = [first, second].map((svc) =>
        svc.convert(s.sessionId, caller).then(
          (value) => void outcomes.push({ status: 'fulfilled', value }),
          (reason: unknown) => void outcomes.push({ status: 'rejected', reason }),
        ),
      );
      // The loser settles while the winner is still held before its resume.
      const loserSettled = await waitFor(() => (outcomes.length > 0 ? true : undefined), 60_000);
      const heldSnapshot = [...outcomes];
      openResumeGate();
      // Each element of `racers` is `.then(onFulfilled, onRejected)` with both
      // handlers pushing to `outcomes` and returning void, so the mapped
      // promise itself never rejects -- it only resolves once the underlying
      // `convert()` call has settled. A regression that makes a racer hang
      // (e.g. the lock bypass above silently stops working) would otherwise
      // hang this whole smoke run with no diagnostic, so bound the wait.
      const allSettledOrTimeout = Promise.race([
        Promise.all(racers).then(() => 'settled' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 30_000)),
      ]);
      if ((await allSettledOrTimeout) === 'timeout') {
        throw new Error(`(e2) not all racers settled within 30000ms; outcomes so far: ${JSON.stringify(outcomes)}`);
      }
      check(
        loserSettled === true && heldSnapshot.length === 1 && heldSnapshot[0].status === 'rejected',
        'the first racer to settle is the loser, rejected while the winner is still held before its resume',
        heldSnapshot.map((r) => r.status),
      );
      const settled = outcomes;
      const won = settled.filter((r) => r.status === 'fulfilled' && r.value.outcome === 'converted');
      const lost = settled.filter((r) => r.status === 'rejected' && isConflict(r.reason));
      check(
        won.length === 1 && lost.length === 1,
        'exactly one conversion succeeds and the other is rejected with the conflict error',
        settled.map((r) => (r.status === 'fulfilled' ? `fulfilled:${r.value.outcome}` : `rejected:${r.reason instanceof Error ? r.reason.message : String(r.reason)}`)),
      );
      const loserReason = settled.find((r) => r.status === 'rejected');
      const loserMessage = loserReason && loserReason.status === 'rejected' && loserReason.reason instanceof Error ? loserReason.reason.message : '';
      check(
        classifyConversionConflict(loserMessage) === 'compare-and-set',
        "the loser's conflict came from the zero-row compare-and-set ('another conversion won'), not from the live-session guard or an early owner check",
        loserMessage,
      );
      const owned = await waitFor(() => (context.sessionManager.getSession(s.sessionId)?.createdBy === userB.id ? true : undefined), 30_000);
      check(owned === true, 'the session ends up running under B', owned);
      await checkWinnerArtifact('(e2)', artifact);
    }

    console.log('\n==> (f) two sessions converted to the same shared account at the same moment');
    {
      const sessions = [await createPersonalSession('f1', 1), await createPersonalSession('f2', 1)];
      const results = await Promise.all(sessions.map((s) => convert(s.sessionId)));
      const bodies = await Promise.all(results.map((r) => r.json() as Promise<Record<string, unknown>>));
      check(
        results.every((r) => r.status === 200) && bodies.every((b) => b.outcome === 'converted'),
        '(f) both conversions succeed',
        { statuses: results.map((r) => r.status), outcomes: bodies.map((b) => b.outcome ?? b.error) },
      );
      // Both wrote the shared account's git config at once: neither entry may be lost.
      for (const s of sessions) {
        const git = await gitStatusAs(accountB, s.worktreePath);
        check(git.exitCode === 0, '(f) `git status` as B works in each converted worktree', git.stderr.trim());
      }
    }
  } catch (err) {
    if (err instanceof SmokeSetupError) {
      console.error(`cannot run: ${err.message}`);
      exitCode = 2;
    } else {
      console.error('SMOKE ERROR:', err instanceof Error ? (err.stack ?? err.message) : String(err));
      failures.push('unexpected exception during the smoke run');
    }
  } finally {
    const residue = await cleanup();
    process.removeListener('SIGINT', onSigint);
    if (accountsTouched) {
      if (residue.length === 0) {
        console.log('  PASS  residue check: account A, account B and the invoking user have no safe.directory line for this run (read-only --get-all)');
        passes++;
      } else {
        for (const r of residue) console.error(`  RESIDUE ${r}`);
        console.error('  FAIL  residue check: remove the lines above by hand, per target:');
        for (const target of targets) {
          console.error(`  ${target.label} (${target.username}):`);
          const scope = target.elevated ? buildWorktreeScopePattern(home) : undefined;
          if (scope !== undefined) console.error(`    ${buildManualRemovalCommandForTarget(target, buildUnsetCommandForPattern(scope))}`);
          else for (const root of variantsOf(scratchRoot)) console.error(`    ${buildManualRemovalCommandForTarget(target, buildUnsetCommandForPattern(buildScratchRootScopePattern(root)))}`);
          for (const p of exactSafeDirPaths) console.error(`    ${buildManualRemovalCommandForTarget(target, buildSafeDirectoryUnsetCommand(p))}`);
        }
        failures.push('safe.directory residue');
      }
    }
  }

  console.log();
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} check(s) failed: ${failures.join('; ')}`);
    return 1;
  }
  if (exitCode !== 0) return exitCode;
  console.log(`PASSED: ${passes} check(s) passed`);
  return 0;
}

// Guarded: importing this module (for the pure helpers) must not run the smoke.
if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('SMOKE FAILED (uncaught):', err instanceof Error ? (err.stack ?? err.message) : String(err));
      process.exit(2);
    });
}
