/**
 * Privilege-elevation helper for server-side operations that must run as the
 * requesting user (multi-user mode).
 *
 * Semantics:
 * - `AUTH_MODE === 'multi-user'` AND `username` is set AND `username` differs
 *   from the server-process user -> elevate via `sudo -u <user>
 *   --preserve-env=... -i <shell argv>`. Because `sudo -i` resets the
 *   environment and chdirs to the target user's HOME, `cwd` and `env` cannot
 *   travel through the outer spawn options; they MUST be written into the
 *   shell text itself (`cd <cwd> || exit 125; export KEY=val ...;
 *   <command>`, built by `buildInnerCommand`). A failed `cd` stops the shell
 *   with CWD_FAILED_EXIT_CODE before the command runs. The PTY worker builds
 *   the same shape in `elevation-args.ts`.
 * - Otherwise (single-user mode, no username, or same-user) -> invoke
 *   `['sh', '-c', command]` directly with no elevation. In that branch `cwd`
 *   and `env` are passed via spawn options (the outer shell is not reset).
 *
 * `preserveEnv` defaults to `['FORCE_COLOR']` (mirroring the PTY worker's
 * default so Node-based agents retain truecolor support across the
 * environment reset that `sudo -i` performs). When `preserveEnv` is passed
 * explicitly the provided list REPLACES the default — callers that want to
 * add to the default should pass `['FORCE_COLOR', 'NO_COLOR', ...]`. Passing
 * `[]` means no preservation flags are emitted. `preserveEnv` only governs
 * which OUTER env vars the elevated shell inherits via the `--preserve-env`
 * flag; the per-call `opts.env` map is delivered separately via `export`
 * statements in the shell text.
 *
 * Elevated delivery: the arguments after `-i` are joined into one string, every
 * character except alphanumerics, `_`, `-` and `$` backslash-escaped, and
 * parsed again by the target user's login shell. Newlines are lost there and
 * `$name` is expanded even inside quotes, so `runAsUser` and `spawnAsUser` put
 * no cwd, env or command text in argv. Their argv is a fixed `sh -c <boot>`;
 * all three travel on stdin as a length-framed preamble. `runAsUser` follows it
 * with `opts.stdin` untouched (or with nothing, so the command sees
 * end-of-file); `spawnAsUser` writes it first and leaves the sink to the
 * caller. See `buildStdinPreambleDelivery`, including why the check that
 * refuses a damaged preamble has to be in argv.
 *
 * `runAsUser` timeout (`timeoutMs`): killing only the spawned wrapper would
 * leave the user-side tree (the login shell and its children) running and
 * holding the output pipes, so on timeout the helper first snapshots the
 * wrapper's descendants from the process table (the ppid graph is readable
 * across users, signalling is not), sends them SIGTERM (elevated: one
 * elevated `kill`; direct: from the server process), then kills the wrapper.
 * Everything after the timer shares one `TIMEOUT_DRAIN_BUDGET_MS` deadline;
 * at the deadline the snapshot and wrapper get SIGKILL, the pipes are
 * abandoned and the call returns the output read so far. A descendant that
 * detaches itself (own `setsid` or a double fork) before the snapshot escapes;
 * the orphan sweep (`orphan-process-sweeper.ts`) covers those.
 */
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Subprocess, FileSink } from 'bun';
import { createLogger } from '../lib/logger.js';
import { listDescendantPids, signalPids } from '../lib/process-tree.js';
import { CWD_FAILED_EXIT_CODE, CWD_FAILED_SENTINEL, buildCwdGuard, shellEscape } from './elevation-args.js';

const logger = createLogger('service:privilege-elevation');

const DEFAULT_PRESERVE_ENV = ['FORCE_COLOR'] as const;

/**
 * `sudo -i` chdirs into the target user's HOME, but the outer `sudo` process
 * still inherits this `chdir(2)` before exec. If the launching process'
 * effective cwd happens to be unreadable by the service user, the spawn
 * aborts with EACCES. `/` is always traversable, so we pin the outer spawn
 * there and let the inner `cd <cwd>` (which runs AS the target user) handle
 * the real landing. Identical reasoning to user-mode.ts:SUDO_NEUTRAL_CWD.
 */
const SUDO_NEUTRAL_CWD = '/';

/**
 * POSIX-conformant env var name: leading letter or underscore, then
 * letters / digits / underscores. Any key that does not match is skipped
 * to prevent shell injection via crafted env-var key names. Mirrors the
 * filter applied at user-mode.ts:528-534.
 */
const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Exit code we surface when the helper kills the child due to timeout.
 * Bun (and POSIX in general) reports signal-killed processes with
 * `exitCode === null` and `signalCode === 'SIGKILL'`. We normalize to the
 * conventional 128 + 9 = 137 so consumers can keep `RunAsUserResult.exitCode`
 * narrowly typed as `number` and check `=== 0` for success; the canonical
 * "did we time out?" signal is the separate `timedOut` boolean.
 */
const TIMEOUT_EXIT_CODE = 137;

/**
 * After `timeoutMs` fires, `runAsUser` gives the terminated tree this long to
 * let go of the pipes before it escalates to SIGKILL and returns whatever
 * output it has read. One shared deadline covers the elevated kill command,
 * the wrapper's exit and both pipe reads, so a call is bounded by
 * `timeoutMs + TIMEOUT_DRAIN_BUDGET_MS` (plus the descendant snapshot, itself
 * bounded at 5 s by `readProcessTable`).
 * @internal Exported for testing.
 */
export const TIMEOUT_DRAIN_BUDGET_MS = 500;

export interface RunAsUserOpts {
  /**
   * Target OS user. When null/undefined or equal to the server-process user,
   * elevation is bypassed. In `AUTH_MODE=none` elevation is always bypassed
   * regardless of this value.
   */
  username: string | null | undefined;
  /**
   * Shell command, run as `sh -c <command>` would run it. May be multi-line and
   * use `$` on both the elevated and the non-elevated branch.
   */
  command: string;
  cwd?: string;
  /**
   * An `undefined`-valued entry UNSETS that key on the bypass branch
   * (`{ ...process.env, ...env }`'s merge excludes it from the child's
   * env, same as `Bun.spawn`'s own `env` option) and is skipped (no
   * export line) on the elevated branch.
   */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /**
   * Env-var names to preserve across the elevated shell via
   * `--preserve-env=NAME1,NAME2,...`. Defaults to `['FORCE_COLOR']`. An empty
   * array suppresses the flag entirely. Ignored when elevation is bypassed.
   */
  preserveEnv?: string[];
  /**
   * Optional bytes to feed to the child's stdin. Use when the command is a
   * sink that reads stdin (e.g. `sh -c 'cat > <dst>'` to materialize a file
   * as the target user, see worktree-service.ts template materialization).
   * String values are encoded as UTF-8; pass a `Uint8Array` for binary
   * content. The command receives exactly these bytes. When omitted, the
   * command has no input to read.
   */
  stdin?: string | Uint8Array;
}

export interface RunAsUserResult {
  stdout: string;
  stderr: string;
  /**
   * Process exit code. When `timedOut === true`, normalized to 137
   * (= 128 + SIGKILL). Otherwise the OS-reported exit code.
   */
  exitCode: number;
  timedOut: boolean;
  /**
   * True only when a `cwd` was given, the command ran elevated, and the inner
   * shell's `cd <cwd>` failed: exit CWD_FAILED_EXIT_CODE AND the guard's
   * CWD_FAILED_SENTINEL line on stderr (see `deriveCwdFailed`). The command
   * never ran. `false` for a timeout, for the non-elevated path (which has no
   * cd guard: Bun rejects the spawn when the cwd is unusable), when no cwd was
   * given, and when the command itself exited 125 without the sentinel -- that
   * is an ordinary non-zero exit. (The PTY path cannot read stderr separately;
   * there exit 125 plus the visible line is the contract.)
   */
  cwdFailed: boolean;
}

/**
 * Indirection so tests can inject a fake spawn. Defaults to `Bun.spawn`.
 * @internal Exported for testing.
 */
export type SpawnFn = (
  args: string[],
  options: Parameters<typeof Bun.spawn>[1],
) => ReturnType<typeof Bun.spawn>;

// Re-exported so the elevation consumers keep importing it from here;
// `elevation-args.ts` is its single writer.
export { shellEscape, CWD_FAILED_EXIT_CODE };

/**
 * Decide whether an outcome is the cd guard's failure rather than the caller's
 * own command: elevated, a cwd was given, no timeout, exit CWD_FAILED_EXIT_CODE
 * AND the sentinel on stderr. Neither half alone is enough.
 * @internal Exported for testing
 */
export function deriveCwdFailed(outcome: {
  elevated: boolean;
  cwd: string | undefined;
  timedOut: boolean;
  exitCode: number;
  stderr: string;
}): boolean {
  return (
    outcome.elevated &&
    outcome.cwd !== undefined &&
    !outcome.timedOut &&
    outcome.exitCode === CWD_FAILED_EXIT_CODE &&
    outcome.stderr.includes(CWD_FAILED_SENTINEL)
  );
}

/**
 * Build the `cd <cwd> || { echo ... >&2; exit 125; }; export K=v ...; <command>`
 * shell string used when elevation is in play. Returns `command` unchanged when there is
 * nothing to prepend. Keys that do not match POSIX env-var naming are
 * silently dropped (with a warn log) to prevent shell injection via crafted
 * key names. An `undefined`-valued entry is also silently skipped (no
 * export line emitted) -- this branch runs inside an elevated `sudo -i`
 * login shell, which already resets the environment except explicitly
 * preserved keys, so "do not export this key" and "the key is unset" are
 * the same outcome here regardless.
 * @internal Exported for testing.
 */
export function buildInnerCommand(
  command: string,
  cwd: string | undefined,
  env: Record<string, string | undefined> | undefined,
): string {
  const exportPairs: string[] = [];
  if (env !== undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      if (!VALID_ENV_KEY.test(key)) {
        logger.warn({ key }, 'runAsUser: skipping env var with invalid key name');
        continue;
      }
      exportPairs.push(`${key}=${shellEscape(value)}`);
    }
  }

  const statements: string[] = [];
  if (cwd !== undefined) {
    // `||` guard (not `&&`/`;`): when the cd fails the caller's command must
    // not run in the login shell's HOME.
    statements.push(buildCwdGuard(cwd));
  }
  if (exportPairs.length > 0) {
    // `export K1=v1 K2=v2` in one statement.
    statements.push(`export ${exportPairs.join(' ')}`);
  }
  if (statements.length === 0) {
    return command;
  }
  return `${statements.join('; ')}; ${command}`;
}

/** Last line of a stdin preamble; the first is a per-call random marker. */
const STDIN_PREAMBLE_END = '#ac-end';

/** Exit code of the boot line when what it read is not the whole preamble. */
const STDIN_PREAMBLE_INCOMPLETE_EXIT_CODE = 70;

/** How to run a command elevated while its stdin stays available to the caller. */
export interface StdinPreambleDelivery {
  /** The trailing argv after `-i`. Carries a byte count and no caller data. */
  shellArgs: ['sh', '-c', string];
  /** Must be the first bytes on the child's stdin; the command's own input follows. */
  preamble: Uint8Array;
}

/**
 * Deliver cwd, env and command as a length-framed preamble on stdin, leaving the
 * rest of stdin to the command. Write `preamble` first, then the command's own
 * input (at once, or over time for a long-lived child), with nothing between.
 *
 * The boot line reads exactly `preamble.byteLength` bytes with `dd bs=1`: one
 * byte per read call, so it cannot take any of the bytes that follow. `head -c`
 * may over-read through buffering on some platforms and would eat the command's
 * input.
 *
 * Fail-closed: the boot line evaluates what it read only when all of these
 * hold, and otherwise exits 70 without running anything:
 *
 * - it starts with this call's `beginMarker` line,
 * - it ends with the end marker,
 * - its byte count is exactly the preamble's (`wc -c`, plus one for the `.`).
 *
 * That covers a wrong count, a truncated preamble, and something else (a login
 * profile) having read part or all of stdin before the boot line started.
 * Markers and count are both needed. The count alone accepts a preamble whose
 * front was read away when the command's own input makes up the length. Markers
 * alone cannot tell a short or long read from a whole one when the text happens
 * to start and end right. The begin marker is random per call, so no command
 * text can supply it; a command that nevertheless contains it as a line is
 * refused with a throw. `echo .` keeps trailing newlines in the capture, so the
 * checks see exactly what was read (the count would also refuse a capture that
 * had lost them).
 *
 * `cd` and `export` run inside the shell that runs the command, not before it
 * is started: an `env.PATH` applies to the command and not to finding that
 * shell. A failed `cd` still ends the call with CWD_FAILED_EXIT_CODE.
 *
 * The check lives in argv on purpose. A check placed inside the stdin content
 * does not run on a path where that content is never read.
 *
 * The boot line itself travels in argv through the login shell's re-parse (see
 * the module header). It must therefore stay one line and use `$` only as
 * `${ac}` and `$(`: `{` and `(` are escaped there, while a bare `$name` would be
 * expanded by the login shell.
 *
 * `beginMarker` is a test seam; leave it to the default.
 */
export function buildStdinPreambleDelivery(
  command: string,
  cwd: string | undefined,
  env: Record<string, string | undefined> | undefined,
  beginMarker: string = `#ac-begin-${randomBytes(16).toString('hex')}`,
): StdinPreambleDelivery {
  const body = `exec sh -c ${shellEscape(buildInnerCommand(command, cwd, env))}`;
  if (body.split('\n').includes(beginMarker)) {
    throw new Error('Command contains a reserved delimiter line; not run');
  }
  const text = `${beginMarker}\n${body}\n${STDIN_PREAMBLE_END}`;
  const length = Buffer.byteLength(text);
  const boot =
    `ac=$(dd bs=1 count=${length} 2>/dev/null; echo .); ` +
    `case "\${ac}" in '${beginMarker}'*'${STDIN_PREAMBLE_END}.') ` +
    `[ "$(printf %s "\${ac}" | wc -c)" -eq ${length + 1} ] && eval "\${ac%.}";; esac; ` +
    `exit ${STDIN_PREAMBLE_INCOMPLETE_EXIT_CODE}`;
  return { shellArgs: ['sh', '-c', boot], preamble: new TextEncoder().encode(text) };
}

/**
 * Call-time read of AUTH_MODE for the spawn / elevation path. Deliberately NOT
 * `serverConfig.AUTH_MODE` (validated once at module load, used by boot-time
 * wiring): the elevation helpers and their tests flip the mode per call. Every
 * call-time `AUTH_MODE` check in the server goes through this function;
 * boot-time wiring reads `serverConfig.AUTH_MODE` in `lib/server-config.ts`.
 */
export function isMultiUserAuthMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTH_MODE === 'multi-user';
}

/**
 * Decide whether `runAsUser` would actually elevate for the given username
 * under the current `AUTH_MODE`. Callers use this to gate companion logic
 * that only makes sense when running as a different OS user (e.g., the
 * source-repo `safe.directory` bootstrap in `worktree-service.ts`).
 *
 * Reads `AUTH_MODE` (via `isMultiUserAuthMode`) and `os.userInfo().username`
 * at call time so the result reflects the same runtime conditions `runAsUser`
 * itself sees.
 */
export function shouldElevateForUser(
  username: string | null | undefined,
): boolean {
  const serverUsername = os.userInfo().username;
  return (
    isMultiUserAuthMode() &&
    typeof username === 'string' &&
    username.length > 0 &&
    username !== serverUsername
  );
}

/** The elevation argv up to and including `-i`; the shell argv follows it. */
function buildElevationPrefix(username: string, preserveEnv: readonly string[]): string[] {
  const args = ['sudo', '-u', username];
  if (preserveEnv.length > 0) {
    args.push(`--preserve-env=${preserveEnv.join(',')}`);
  }
  args.push('-i');
  return args;
}

/**
 * Build an argv that carries the command itself, for the timeout path's `kill`
 * command. On the elevated branch the login shell re-parses it (see the module
 * header), so it is only fit for a single-line command with no `$name` in it,
 * cwd or env. Pure function so tests can assert the shape without spawning a
 * real process.
 * @internal Exported for testing.
 */
export function buildSpawnArgs(
  username: string | null | undefined,
  command: string,
  preserveEnv: readonly string[],
  serverUsername: string,
  multiUser: boolean,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
): { args: string[]; elevated: boolean } {
  const shouldElevate =
    multiUser &&
    typeof username === 'string' &&
    username.length > 0 &&
    username !== serverUsername;

  if (!shouldElevate) {
    // Non-elevated branch: spawn options carry cwd/env directly (no
    // environment reset), so the inner command stays as-is.
    return { args: ['sh', '-c', command], elevated: false };
  }

  // Elevated branch: `sudo -i` resets env and chdirs to target HOME, so cwd
  // and env MUST be interpolated into the inner command.
  const innerCommand = buildInnerCommand(command, cwd, env);
  const args = [...buildElevationPrefix(username, preserveEnv), 'sh', '-c', innerCommand];
  return { args, elevated: true };
}

/**
 * Send `signal` to `pids` as `username` through ONE elevated `kill` command.
 * Module-private on purpose: it is part of `runAsUser`'s timeout path, builds
 * its argv with {@link buildSpawnArgs} and spawns through the SAME injected
 * `spawn`, and never goes through `runAsUser` itself (no recursion). The exit
 * code is not interpreted: a pid the user cannot signal (a root-owned helper
 * in the snapshot) makes `kill` exit non-zero while the others are still
 * signalled. Never rejects.
 */
async function signalPidsAsUser(
  pids: number[],
  signal: 'TERM' | 'KILL',
  username: string,
  serverUsername: string,
  spawn: SpawnFn,
): Promise<void> {
  try {
    const { args } = buildSpawnArgs(
      username,
      `kill -s ${signal} -- ${pids.join(' ')}`,
      [],
      serverUsername,
      true,
      undefined,
      undefined,
    );
    const proc = spawn(args, { stdout: 'ignore', stderr: 'ignore', cwd: SUDO_NEUTRAL_CWD });
    await proc.exited;
  } catch (error) {
    logger.warn({ err: error, username, signal }, 'runAsUser timeout: signalling the user-side tree failed');
  }
}

/**
 * Accumulates a piped stream with a reader so that what was read so far stays
 * available when the stream never closes (`Response.text()` would not resolve).
 */
function drainStream(stream: ReadableStream<Uint8Array>): {
  done: Promise<void>;
  text: () => string;
  cancel: () => Promise<void>;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch {
      // A cancelled or errored stream ends the drain with what was read.
    }
  })();
  return {
    done,
    text: () => text,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/** Resolves true when `work` settles within `ms`, false otherwise. Leaves no timer behind. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(ms, 0));
  });
  try {
    return await Promise.race([work.then(() => true as const), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `command` as `opts.username`, elevating via the elevation wrapper when
 * necessary.
 *
 * See module-level docs for full semantics.
 *
 * Timeout contract (`opts.timeoutMs` > 0): when the deadline passes, the
 * descendants of the spawned wrapper are snapshotted BEFORE any signal (a
 * killed shell reparents its children to init), sent SIGTERM (elevated: one
 * elevated `kill -s TERM -- <pids>`; direct: from the server process), and the
 * wrapper is killed. The call then waits at most {@link TIMEOUT_DRAIN_BUDGET_MS}
 * for the wrapper to exit, the kill command to finish and both pipes to close;
 * at that deadline the snapshot and wrapper get SIGKILL, the pipes are
 * abandoned and the call returns. The result has `timedOut: true`, exit code
 * 137, and `stdout` / `stderr` holding whatever was read, which may be PARTIAL.
 * Worst-case bound: `timeoutMs` + 5 s (the `ps` process-table bound of the
 * snapshot) + 500 ms (`TIMEOUT_DRAIN_BUDGET_MS`). The drain clock starts AFTER
 * the snapshot returns so a slow `ps` cannot eat the SIGTERM grace. Limit: a descendant that detaches
 * itself (own `setsid` or a double fork) before the snapshot escapes; the
 * orphan sweep covers those. The bound holds in BOTH orders: timer before
 * the wrapper exits (tree terminated, 500 ms drain), and wrapper exit before
 * the pipes close (streams abandoned at `timeoutMs`, partial output,
 * `timedOut: true` / 137; no snapshot, signal or drain budget, because the
 * children were reparented and cannot be identified, so a background child
 * that still holds the pipes is left alive). Without `timeoutMs` no timer,
 * snapshot or kill command exists, and a surviving child holding the pipes
 * after the wrapper exits makes the call wait: passing a timeout is the
 * caller's choice.
 *
 * `listDescendants` is a test seam for the descendant walk, not a caller option.
 */
export async function runAsUser(
  opts: RunAsUserOpts,
  spawn: SpawnFn = Bun.spawn,
  listDescendants: typeof listDescendantPids = listDescendantPids,
): Promise<RunAsUserResult> {
  const preserveEnv = opts.preserveEnv ?? [...DEFAULT_PRESERVE_ENV];
  const serverUsername = os.userInfo().username;

  const elevated = shouldElevateForUser(opts.username);

  const spawnOptions: Parameters<typeof Bun.spawn>[1] = {
    stdout: 'pipe',
    stderr: 'pipe',
  };
  let args: string[];
  if (elevated) {
    // cwd / env travel on stdin with the command (the login shell would reset
    // them anyway), so the outer spawn pins to a neutral cwd (see
    // SUDO_NEUTRAL_CWD) and does not forward `opts.env`.
    const { shellArgs, preamble } = buildStdinPreambleDelivery(opts.command, opts.cwd, opts.env);
    args = [...buildElevationPrefix(opts.username as string, preserveEnv), ...shellArgs];
    // With no caller stdin the preamble is everything: the command sees EOF.
    const callerStdin = opts.stdin ?? '';
    const callerBytes = typeof callerStdin === 'string' ? new TextEncoder().encode(callerStdin) : callerStdin;
    spawnOptions.stdin = Buffer.concat([preamble, callerBytes]);
    spawnOptions.cwd = SUDO_NEUTRAL_CWD;
  } else {
    // The outer shell is the one that runs the command, so cwd / env / stdin
    // flow through spawn options.
    args = ['sh', '-c', opts.command];
    if (opts.stdin !== undefined) {
      // Bun's `stdin` option takes a Uint8Array; strings are UTF-8 encoded.
      spawnOptions.stdin = typeof opts.stdin === 'string' ? new TextEncoder().encode(opts.stdin) : opts.stdin;
    }
    if (opts.cwd !== undefined) {
      spawnOptions.cwd = opts.cwd;
    }
    if (opts.env !== undefined) {
      // Bun.spawn's `env` option REPLACES the child environment (it does not
      // merge with process.env), so we must layer `opts.env` over the parent
      // environment ourselves. Without this, callers that pass a single
      // override (e.g., GIT_TERMINAL_PROMPT=0) lose PATH/HOME/etc. and the
      // command typically fails to resolve. Matches the pattern used by
      // repository-description-generator.ts:110-115. The elevated branch
      // does not need this because `export K=v` inside the inner shell
      // augments the login shell's environment rather than replacing it.
      spawnOptions.env = { ...process.env, ...opts.env };
    }
  }

  const proc = spawn(args, spawnOptions);

  // stdout/stderr are guaranteed ReadableStream because we requested 'pipe'
  // above; Bun's discriminated return type also admits `number` (fd) for the
  // non-pipe branches, hence the cast. They are read from the start so a
  // stream that never closes still yields what it produced.
  const out = drainStream(proc.stdout as ReadableStream<Uint8Array>);
  const err = drainStream(proc.stderr as ReadableStream<Uint8Array>);

  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let finishTimeoutPhase!: () => void;
  const timeoutPhaseDone = new Promise<void>((resolve) => {
    finishTimeoutPhase = resolve;
  });

  const runTimeoutPhase = async (): Promise<void> => {
    // Snapshot before any signal: a killed shell reparents its children to
    // init and the walk would no longer reach them.
    const descendants = await listDescendants(proc.pid);
    logger.warn(
      { username: opts.username ?? null, elevated, timeoutMs: opts.timeoutMs, descendantCount: descendants.length },
      'runAsUser timed out; terminating the process tree',
    );
    const deadline = Date.now() + TIMEOUT_DRAIN_BUDGET_MS;

    const signalTree = (signalName: 'TERM' | 'KILL'): Promise<void> => {
      if (descendants.length === 0) return Promise.resolve();
      if (elevated) {
        return signalPidsAsUser(descendants, signalName, opts.username as string, serverUsername, spawn);
      }
      signalPids(descendants, signalName === 'TERM' ? 'SIGTERM' : 'SIGKILL');
      return Promise.resolve();
    };

    const termDone = signalTree('TERM');
    proc.kill();

    const settled = await settlesWithin(
      Promise.all([termDone, proc.exited, out.done, err.done]),
      deadline - Date.now(),
    );
    if (!settled) {
      // Fire-and-forget: nothing pending may extend the return.
      void signalTree('KILL');
      proc.kill('SIGKILL');
      await Promise.all([out.cancel(), err.cancel()]);
      await settlesWithin(Promise.all([out.done, err.done]), 25);
    }
  };

  // The wrapper may exit before the pipes close (a backgrounded child still
  // holds them). Track that so the timer, which stays armed until both pipes
  // settle, knows which phase to run.
  let wrapperExited = false;
  let wrapperExitCode: number | null | undefined;
  void proc.exited.then((code) => {
    wrapperExited = true;
    wrapperExitCode = code;
  });

  // Wrapper already gone, pipes still open: its children were reparented
  // before the timer fired, so there is no tree to snapshot or signal and no
  // TERM grace to wait for. Abandon the streams and return what was read.
  const runExitedFirstPhase = async (): Promise<void> => {
    logger.warn(
      { username: opts.username ?? null, elevated, timeoutMs: opts.timeoutMs, wrapperExitCode },
      `runAsUser: wrapper exited (code ${wrapperExitCode}) but the output pipes stayed open past timeoutMs; ` +
        'a background child is holding them and cannot be identified',
    );
    await Promise.all([out.cancel(), err.cancel()]);
    await settlesWithin(Promise.all([out.done, err.done]), 25);
  };

  if (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      (wrapperExited ? runExitedFirstPhase() : runTimeoutPhase())
        .catch((error) => {
          logger.warn({ err: error }, 'runAsUser timeout handling failed');
          proc.kill('SIGKILL');
        })
        .finally(finishTimeoutPhase);
    }, opts.timeoutMs);
  }

  // Bun resolves `proc.exited` to `null` for signal-killed processes; the
  // helper normalizes that to TIMEOUT_EXIT_CODE so the public type stays
  // `number`. `timedOut` is the canonical signal -- consumers should branch
  // on it, not on the exit code, to decide "did we hit the timeout?".
  const rawExitCode = await Promise.race([proc.exited, timeoutPhaseDone]);
  if (!timedOut) {
    // The timer stays armed until both pipes settle, not just until the
    // wrapper exits: a surviving child can hold them open past `exited`.
    await Promise.race([Promise.all([out.done, err.done]), timeoutPhaseDone]);
  }
  if (timeoutHandle !== undefined) {
    clearTimeout(timeoutHandle);
  }
  if (timedOut) {
    await timeoutPhaseDone;
  }
  const exitCode = timedOut
    ? TIMEOUT_EXIT_CODE
    : typeof rawExitCode === 'number'
      ? rawExitCode
      : TIMEOUT_EXIT_CODE;
  const stdout = out.text();
  const stderr = err.text();

  logger.info(
    { username: opts.username ?? null, elevated, exitCode, timedOut },
    'runAsUser completed',
  );

  const cwdFailed = deriveCwdFailed({ elevated, cwd: opts.cwd, timedOut, exitCode, stderr });

  return { stdout, stderr, exitCode, timedOut, cwdFailed };
}

/**
 * Recursive `rm` as the requesting user.
 *
 * Layer-correctness helper: encapsulates the canonical `rm -rf -- <path>`
 * elevated-removal pattern that consumers (worktree deletion, partial-clone
 * cleanup, hook teardown, ...) would otherwise inline. Mirrors how
 * `lib/git.ts` encapsulates git command construction.
 *
 * Semantics:
 * - `null` / `undefined` / single-user-mode username bypasses elevation via
 *   {@link runAsUser}'s own short-circuit.
 * - Pins outer cwd to `/` because the target path itself may not exist
 *   anymore (e.g., partial deletion left behind by a prior failure).
 * - Idempotent: POSIX `rm -rf --` does not fail on missing paths.
 * - `--` terminates option parsing so paths beginning with `-` are still
 *   treated as paths, not flags.
 *
 * Returns the underlying {@link RunAsUserResult} so callers can branch on
 * `exitCode` / `timedOut` and surface a meaningful error.
 *
 * `runAsUserImpl` is an optional injection point so service classes that
 * already accept a test-seam `runAsUser` (e.g.
 * {@link WorktreeService.runAsUserImpl}) can route through their own seam
 * rather than the module-level export -- otherwise tests that mock
 * `runAsUserImpl` would not capture rm calls funnelled through this helper.
 */
export async function rmRecursiveAsUser(
  path: string,
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<RunAsUserResult> {
  const impl = opts.runAsUserImpl ?? runAsUser;
  return impl({
    username,
    command: `rm -rf -- ${shellEscape(path)}`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Send `signal` to `pid` as the requesting user.
 *
 * Layer-correctness helper: encapsulates the canonical `kill -s <SIG> --
 * <pid>` elevated-signal pattern for consumers that need to terminate a
 * process owned by a different OS user (e.g. multi-user orphan-worker
 * cleanup, where the worker's PID was spawned via `resolveSpawnUsername` and
 * the server process cannot signal it directly -- `process.kill(pid, sig)`
 * raises `EPERM` for a cross-user PID).
 *
 * Semantics:
 * - `null` / `undefined` / single-user-mode username bypasses elevation via
 *   {@link runAsUser}'s own short-circuit.
 * - Pins outer cwd to `/`, mirroring {@link rmRecursiveAsUser} -- the target
 *   process's cwd is irrelevant to signalling it, and pinning avoids any
 *   EACCES from an unreadable inherited cwd.
 * - Does NOT interpret the kill's outcome (`ESRCH`, already-dead, etc.) --
 *   returns the underlying {@link RunAsUserResult} unchanged so callers
 *   branch on `exitCode` themselves, exactly like {@link rmRecursiveAsUser}.
 *   This is deliberate: whether a non-zero exit means "already dead, fine"
 *   or "genuinely failed to kill" is the caller's semantics, not this
 *   primitive's.
 * - `pid` is validated as a positive integer before being interpolated into
 *   the shell command. Unlike string paths there is no `shellEscape` step
 *   for a bare numeric argument, so this check is the injection-safety
 *   equivalent for this argument -- a non-integer or non-positive value
 *   never reaches the shell string.
 *
 * `runAsUserImpl` is an optional injection point mirroring
 * {@link rmRecursiveAsUser}'s DI seam for test-correctness.
 */
export async function killAsUser(
  pid: number,
  signal: 'SIGTERM' | 'SIGKILL',
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<RunAsUserResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`killAsUser: pid must be a positive integer, got ${pid}`);
  }
  const impl = opts.runAsUserImpl ?? runAsUser;
  return impl({
    username,
    command: `kill -s ${signal.replace(/^SIG/, '')} -- ${pid}`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Group form of {@link killAsUser}: signal every member of process group
 * `pgid` as `username` (`kill -s <SIG> -- -<pgid>`). The `--` makes the
 * negative id safe as an operand. Same strict-thin-wrapper contract as
 * `killAsUser`: no semantic layering, the `RunAsUserResult` is returned
 * unchanged.
 */
export async function killProcessGroupAsUser(
  pgid: number,
  signal: 'SIGTERM' | 'SIGKILL',
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<RunAsUserResult> {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    throw new Error(`killProcessGroupAsUser: pgid must be a positive integer, got ${pgid}`);
  }
  const impl = opts.runAsUserImpl ?? runAsUser;
  return impl({
    username,
    command: `kill -s ${signal.replace(/^SIG/, '')} -- -${pgid}`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Check whether process group `pgid` still has any live member, as
 * `username` (`kill -s 0 -- -<pgid>`, no signal actually sent). Same
 * strict-thin-wrapper contract as {@link killProcessGroupAsUser}: no
 * semantic layering beyond the exit-code-to-boolean mapping, the
 * `RunAsUserResult` details are not otherwise interpreted.
 *
 * POSIX: `kill -s 0` on a negative pid succeeds (exit 0) iff at least one
 * process in that group still exists. The signal is spelled `-s 0`, not the
 * bare `-0` flag: a target user's login shell may be `dash`, whose `kill`
 * builtin misparses `-0 -- -<pgid>` (a combined flag immediately before `--`
 * and a negative number) and always exits 2 regardless of whether the group
 * is alive -- confirmed by direct reproduction under `dash`; `-s 0` with the
 * same `--`-guarded negative pgid parses correctly there. `opts.runAsUserImpl`
 * mirrors the sibling helpers' DI seam for test-correctness.
 */
export async function isProcessGroupAliveAsUser(
  pgid: number,
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<boolean> {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    throw new Error(`isProcessGroupAliveAsUser: pgid must be a positive integer, got ${pgid}`);
  }
  const impl = opts.runAsUserImpl ?? runAsUser;
  const result = await impl({
    username,
    command: `kill -s 0 -- -${pgid}`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
  // A timed-out or cwd-failed probe never actually ran the `kill -s 0`
  // check, so it cannot confirm the group is gone -- treat it as still
  // alive (fail closed) rather than reading its non-zero exit code as a
  // negative liveness result.
  if (result.timedOut || result.cwdFailed) {
    return true;
  }
  return result.exitCode === 0;
}

/**
 * What `kill -s 0` said about a process group. `gone` only when it ran and
 * reported that there is no such process. `unknown` when it gave no answer: the
 * elevation refused, the command timed out, or the group may not be signalled.
 */
export type ProcessGroupState = { state: 'gone' } | { state: 'alive' } | { state: 'unknown'; reason: string };

/**
 * Ask about process group `pgid` as `username`, for a caller that must not act
 * until the group is gone; {@link isProcessGroupAliveAsUser} reads any non-zero
 * exit as "no member left".
 */
export async function probeProcessGroupAsUser(
  pgid: number,
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<ProcessGroupState> {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    throw new Error(`probeProcessGroupAsUser: pgid must be a positive integer, got ${pgid}`);
  }
  const impl = opts.runAsUserImpl ?? runAsUser;
  // The status record carries a token of this invocation, so only the command
  // itself prints one and its presence says the probe ran; what `kill` said is
  // taken from that record alone, as the rest of the output may hold anything a
  // login profile prints.
  const token = `AC_KILL_${crypto.randomUUID().replace(/-/g, '')}`;
  const result = await impl({
    username,
    command: `LC_ALL=C; export LC_ALL; said=$(kill -s 0 -- -${pgid} 2>&1); status=$?; printf '\\n${token}:%s:%s\\n' "$status" "$(printf %s "$said" | tr '\\n' ' ')"`,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
  if (result.timedOut) return { state: 'unknown', reason: 'the check timed out' };
  const records = result.stdout.split('\n').filter((line) => line.startsWith(`${token}:`));
  const answer = records.length === 1 ? /^[^:]+:(\d+):(.*)$/.exec(records[0]!) : null;
  if (!answer) {
    return { state: 'unknown', reason: `the check did not run (exit code ${result.exitCode}: ${result.stderr.trim().slice(0, 200)})` };
  }
  const [, status, said] = answer;
  if (status === '0') return { state: 'alive' };
  if (said!.includes('No such process')) return { state: 'gone' };
  return { state: 'unknown', reason: said!.slice(0, 200) };
}

/**
 * Discover the process-group id of the leader an elevated
 * `spawnAsUser({ newProcessGroup: true })` created, given the PID the server
 * holds (the elevation wrapper). Runs as the target user through
 * `runAsUser`: the wrapper's children are listed with `pgrep -P`, then (one
 * level deeper, for a `setsid` that forked) their children, and a candidate
 * is accepted only when `pgid === pid` -- i.e. it really leads a group. The
 * server cannot signal the wrapper's own group (it is the server's), so a
 * candidate that does not lead its group is never used.
 *
 * Resolves to the pgid, or `null` when nothing qualified (the wrapper has no
 * qualifying descendant yet, has already gone, or the probe failed/timed
 * out). Single writer of this discovery chain.
 */
export async function discoverElevatedPgid(
  wrapperPid: number,
  username: string | null | undefined,
  opts: { timeoutMs?: number; runAsUserImpl?: typeof runAsUser } = {},
): Promise<number | null> {
  if (!Number.isInteger(wrapperPid) || wrapperPid <= 0) {
    throw new Error(`discoverElevatedPgid: wrapperPid must be a positive integer, got ${wrapperPid}`);
  }
  const impl = opts.runAsUserImpl ?? runAsUser;
  const w = wrapperPid;
  // The probe is fed to `sh -s` on stdin. `runAsUser` keeps it, like any
  // command, off the elevated argv.
  const script =
    `for c in $(pgrep -P ${w}) $(for x in $(pgrep -P ${w}); do pgrep -P $x; done); do\n` +
    '  g=$(ps -o pgid= -p $c | tr -d " ")\n' +
    '  if [ "$g" = "$c" ]; then echo "PGID=$g"; exit 0; fi\n' +
    'done\n' +
    'exit 1\n';
  const result = await impl({ username, command: 'sh -s', stdin: script, cwd: '/', timeoutMs: opts.timeoutMs });
  if (result.timedOut || result.exitCode !== 0) return null;
  const match = /^PGID=(\d+)\s*$/m.exec(result.stdout);
  if (!match) return null;
  const pgid = Number(match[1]);
  return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
}

/**
 * Write `content` to `filePath` as `username`, creating the containing
 * directory if necessary, with the file forced to mode 0600 regardless of the
 * ambient umask.
 *
 * Layer-correctness helper: encapsulates the canonical
 * `mkdir -p && umask 077 && cat > <dst>` elevated-write pattern for SECRET
 * payloads (bearer tokens, etc). Distinct from `worktree-service.ts`'s
 * `makeUserOwnedTemplateSink`, which deliberately relies on the ambient umask
 * for non-secret template files — `umask 077` here is the key difference,
 * forcing 0600 so the secret is not group/world-readable irrespective of the
 * target user's default umask.
 *
 * Semantics:
 * - `null` / `undefined` / single-user-mode username bypasses elevation via
 *   {@link runAsUser}'s own short-circuit (content is still written, just not
 *   elevated).
 * - Pins outer cwd to `/` (the destination directory may not exist yet).
 * - `runAsUserImpl` is an optional injection point mirroring
 *   {@link rmRecursiveAsUser}'s DI seam for test-correctness.
 *
 * Returns the underlying {@link RunAsUserResult} so callers can branch on
 * `exitCode` / `timedOut` and surface a meaningful error.
 */
export async function writeUserOwnedSecretFile(opts: {
  username: string;
  filePath: string;
  content: string;
  timeoutMs?: number;
  runAsUserImpl?: typeof runAsUser;
}): Promise<RunAsUserResult> {
  const impl = opts.runAsUserImpl ?? runAsUser;
  const dir = path.dirname(opts.filePath);
  // `cat >` preserves an existing file's mode, so a pre-existing file at a
  // looser mode (e.g. leftover 0644) would silently survive the write and
  // break the 0600 guarantee. Remove any pre-existing file first so a fresh
  // 0600 file is always created under `umask 077`.
  const command = `rm -f -- ${shellEscape(opts.filePath)} && mkdir -p -- ${shellEscape(dir)} && umask 077 && cat > ${shellEscape(opts.filePath)}`;
  return impl({
    username: opts.username,
    command,
    stdin: opts.content,
    cwd: '/',
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Options for `spawnAsUser`. Mirrors the elevation-relevant subset of
 * `RunAsUserOpts`, minus one-shot-only concerns (`timeoutMs`, `stdin` bytes).
 */
export interface SpawnAsUserOpts {
  /**
   * Target OS user. Same semantics as `RunAsUserOpts.username`: null /
   * undefined / equal-to-server-user / `AUTH_MODE !== 'multi-user'` all
   * bypass elevation.
   */
  username: string | null | undefined;
  /**
   * Shell command, run as `sh -c <command>` would run it. May be multi-line and
   * use `$` on both the elevated and the non-elevated branch.
   */
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Non-elevated branch only: the environment `env` is layered over.
   * Defaults to `process.env` -- the server's own environment, inherited
   * unchanged, which is today's behaviour for every caller that omits it.
   * Pass a pre-filtered base (e.g. `getCleanChildProcessEnv()`, the same
   * helper the terminal direct spawn path uses) when the child must NOT
   * inherit the server's own `AGENT_CONSOLE_*` identity or server-only
   * config. Ignored on the elevated branch: the login-shell reset performed
   * by the elevation helper is already a clean base there, and `env` is
   * exported by the delivered shell text instead.
   */
  baseEnv?: Record<string, string>;
  /**
   * Env-var names to preserve across the elevated shell via
   * `--preserve-env=NAME1,NAME2,...`. Defaults to `['FORCE_COLOR']`. An empty
   * array suppresses the flag entirely. Ignored when elevation is bypassed.
   */
  preserveEnv?: string[];
  /**
   * Start the child in its own process group (pgid === leader pid) so the
   * whole tree can be signalled as one. Check
   * `SpawnAsUserResult.ownsProcessGroup` / `elevatedGroup` for what
   * actually happened.
   *
   * Non-elevated branch: the server spawns the child detached and signals the
   * tree with `process.kill(-pid, sig)`.
   *
   * Elevated branch: the delivered command is replaced by `exec setsid sh -c
   * <command>`, run after the `cd` / `export` of the preamble's shell, so the
   * leader is created as the target user. The held wrapper PID stays in the
   * server's own group, so the group cannot be created from outside. The
   * server cannot signal that group itself either; the caller
   * discovers its id with `discoverElevatedPgid` and signals it with
   * `killProcessGroupAsUser`. `SpawnAsUserResult.elevatedGroup` reports it.
   */
  newProcessGroup?: boolean;
  /**
   * Spawn the process the server holds (the elevation wrapper when elevated) as
   * the leader of a session of its own, so that everything started below it
   * stays in that session until it calls `setsid` itself.
   */
  ownSession?: boolean;
}

/**
 * Long-lived spawn result. Unlike `runAsUser`, the caller manages the
 * lifecycle of the returned subprocess (write to stdin over time, kill, etc).
 */
export interface SpawnAsUserResult {
  /**
   * The live Bun subprocess. Discriminated to the `'pipe','pipe','pipe'`
   * variant so callers retain typed access to `stdin` / `stdout` / `stderr`
   * as the corresponding streams.
   */
  subprocess: Subprocess<'pipe', 'pipe', 'pipe'>;
  /**
   * Alias for `subprocess.stdin` so callers that previously stored
   * `subprocess.stdin` separately (e.g. `StoredProcess.stdin` in
   * `interactive-process-manager.ts`) can keep the existing field shape.
   */
  stdin: FileSink;
  /** Whether the spawn was elevated via `sudo`. Useful for logging. */
  elevated: boolean;
  /**
   * True when the child leads its own process group (pgid === pid), i.e.
   * `newProcessGroup` was requested and honoured. Absent/false otherwise.
   */
  ownsProcessGroup?: boolean;
  /**
   * True when the elevated branch wrapped the command so its leader is a
   * process-group leader owned by the target user (`newProcessGroup` on an
   * elevated spawn). The held PID is still the elevation wrapper; the group
   * id must be discovered with `discoverElevatedPgid`. Absent/false
   * otherwise.
   */
  elevatedGroup?: boolean;
}

/**
 * Indirection so tests can inject a fake spawnAsUser implementation. Mirrors
 * the {@link SpawnFn} pattern used by `runAsUser`.
 * @internal Exported for testing.
 */
export type SpawnAsUserFn = (opts: SpawnAsUserOpts) => SpawnAsUserResult;

/**
 * A `FileSink`'s `write` / `flush` may return a promise (`write` too, despite
 * its declared type). With a large preamble and a child that has already exited
 * it rejects with EPIPE, which would otherwise be an unhandled rejection.
 */
function observeStdinPreambleWrite(
  result: number | Promise<number>,
  username: string | null | undefined,
): void {
  if (result instanceof Promise) {
    result.catch((err: unknown) => {
      logger.warn({ err, username: username ?? null }, 'spawnAsUser: writing the stdin preamble failed');
    });
  }
}

/**
 * Long-lived counterpart to {@link runAsUser}. Spawns `command` as
 * `opts.username` (elevating via `sudo` when necessary) and returns the live
 * `Subprocess` plus its `stdin` `FileSink` so callers can write over time
 * and kill on demand.
 *
 * Use this when the caller needs to:
 * - feed bytes to the child's stdin across multiple turns
 * - send SIGTERM / SIGKILL at a later point
 * - read stdout / stderr as streams rather than waiting for a final blob
 *
 * Use {@link runAsUser} when the caller wants a one-shot exec with optional
 * stdin bytes and a fixed timeout.
 *
 * On the elevated branch cwd, env and command are delivered over stdin, as in
 * {@link runAsUser} ({@link buildStdinPreambleDelivery}): the preamble is
 * written to the sink before this function returns, so whatever the caller
 * writes afterwards reaches the command with nothing in between. A caller that
 * feeds nothing still has to `end()` the sink. If the preamble does not arrive
 * whole (for example the child has already exited), nothing runs and the exit
 * code carries the failure.
 *
 * Lifecycle is fully the caller's responsibility -- no timeout, no auto-kill.
 */
export function spawnAsUser(
  opts: SpawnAsUserOpts,
  spawn: SpawnFn = Bun.spawn,
): SpawnAsUserResult {
  const preserveEnv = opts.preserveEnv ?? [...DEFAULT_PRESERVE_ENV];
  const elevated = shouldElevateForUser(opts.username);

  const spawnOptions: Parameters<typeof Bun.spawn>[1] = {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  };
  const ownsProcessGroup = !elevated && opts.newProcessGroup === true;
  let args: string[];
  let preamble: Uint8Array | undefined;
  if (elevated) {
    // cwd / env travel on stdin with the command (the login shell would reset
    // them anyway), so the outer spawn pins to SUDO_NEUTRAL_CWD and does not
    // forward `opts.env`.
    const command = opts.newProcessGroup
      ? `exec setsid sh -c ${shellEscape(opts.command)}`
      : opts.command;
    const delivery = buildStdinPreambleDelivery(command, opts.cwd, opts.env);
    args = [...buildElevationPrefix(opts.username as string, preserveEnv), ...delivery.shellArgs];
    preamble = delivery.preamble;
    spawnOptions.cwd = SUDO_NEUTRAL_CWD;
  } else {
    // cwd / env flow through spawn options; `opts.env` is layered over
    // `opts.baseEnv` (default `process.env`) because `Bun.spawn`'s `env`
    // option REPLACES (not merges) the child environment. When neither is
    // given the option is left unset and the child inherits `process.env`.
    args = ['sh', '-c', opts.command];
    if (ownsProcessGroup) {
      spawnOptions.detached = true;
    }
    if (opts.cwd !== undefined) {
      spawnOptions.cwd = opts.cwd;
    }
    if (opts.env !== undefined || opts.baseEnv !== undefined) {
      spawnOptions.env = { ...(opts.baseEnv ?? process.env), ...opts.env };
    }
  }

  // Bun's `detached` is `setsid`.
  if (opts.ownSession) spawnOptions.detached = true;

  // `Bun.spawn`'s discriminated return type narrows on the stdio options we
  // pass. We always request `'pipe'` for all three streams above, so the
  // returned subprocess is of the fully-piped variant. The `as` is a single
  // direct cast at the boundary (no `unknown` intermediate); it does not
  // change any runtime behaviour.
  const subprocess = spawn(args, spawnOptions) as Subprocess<
    'pipe',
    'pipe',
    'pipe'
  >;

  // Before returning, so no caller write can get in front of it.
  if (preamble !== undefined) {
    observeStdinPreambleWrite(subprocess.stdin.write(preamble), opts.username);
    observeStdinPreambleWrite(subprocess.stdin.flush(), opts.username);
  }

  logger.info(
    { username: opts.username ?? null, elevated },
    'spawnAsUser spawned',
  );

  return {
    subprocess,
    stdin: subprocess.stdin,
    elevated,
    ownsProcessGroup,
    elevatedGroup: elevated && opts.newProcessGroup === true,
  };
}
