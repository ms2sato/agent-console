/**
 * OS user lookup helpers.
 *
 * Resolves an OS username to its UID and home directory using platform-native
 * tools (`dscl` on macOS, `id` + `getent` on Linux). Extracted from
 * `MultiUserMode` so the same logic is reusable from non-auth contexts (e.g.,
 * `SharedAccountRegistry` startup resolution) without going through a class.
 */

import * as os from 'os';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('os-user-lookup');

export interface OsUserInfo {
  uid: number;
  homeDir: string;
}

/**
 * Function shape for `lookupOsUser`. Exposed so consumers can inject a stub
 * in tests without monkey-patching `Bun.spawn`.
 *
 * Throw semantics are intentionally NOT part of this type's contract:
 * `Promise<OsUserInfo | null>` cannot structurally forbid rejection, so
 * nothing stops an injected implementation (a test stub, or a hypothetical
 * future real implementation) from throwing, even though the built-in
 * `lookupOsUser` below never does. Do not assume "never throws" just because
 * the default implementation happens to hold that property.
 *
 * Each caller that accepts an injectable `LookupOsUserFn` MUST make an
 * explicit decision about how to handle a rejection:
 * - `worker-manager.ts` (`activateAgentWorkerPty`) folds a throw into its
 *   existing "skip MCP token mint, don't fail activation" non-fatal path.
 * - `shared-account-registry.ts` (`SharedAccountRegistry.create`) keeps its
 *   fail-fast-at-startup behavior but wraps the error with a message that
 *   distinguishes "OS lookup failed unexpectedly" from "account genuinely
 *   missing".
 * - `user-mode.ts` calls the concrete `lookupOsUser` function directly (not
 *   through this injectable type), so it is exempt: `lookupOsUser` is
 *   contractually never-throwing, and there is no DI seam through which a
 *   throwing implementation could be substituted.
 */
export type LookupOsUserFn = (username: string) => Promise<OsUserInfo | null>;

/**
 * Bound on a single spawned lookup subprocess (`id` / `getent` / `dscl`).
 * These calls are normally near-instant (a local NSS/directory lookup), so a
 * few seconds is generous headroom for a slow backend (LDAP, a flaky NSS
 * module) while still bounding a genuinely stuck call -- a caller on the
 * `hookCallerContextFromOriginSession` path (e.g. `SessionManager.pauseSession`,
 * which has already stopped the worker before this lookup runs) must not be
 * blocked indefinitely by it.
 */
const LOOKUP_SUBPROCESS_TIMEOUT_MS = 3_000;

/**
 * Grace between the SIGTERM and the SIGKILL sent to a timed-out lookup
 * subprocess. A well-behaved `id` / `getent` / `dscl` exits on SIGTERM;
 * this reaches the rare one that ignores it (e.g. blocked in an
 * uninterruptible syscall, or whatever made it hang in the first place).
 */
const LOOKUP_KILL_GRACE_MS = 500;

/** Test seam for the spawned lookup subprocess. Defaults to `Bun.spawn`. */
type SpawnFn = typeof Bun.spawn;
type SpawnedProc = ReturnType<SpawnFn>;

export interface LookupSubprocessOpts {
  /** Overrides {@link LOOKUP_SUBPROCESS_TIMEOUT_MS} for tests. */
  timeoutMs?: number;
  /** Test seam: injected spawn implementation. Defaults to `Bun.spawn`. */
  spawnImpl?: SpawnFn;
}

/**
 * Terminates a timed-out lookup subprocess: SIGTERM first, then SIGKILL
 * after {@link LOOKUP_KILL_GRACE_MS} if it is still around -- a child that
 * ignores SIGTERM (traps it, or is blocked in an uninterruptible syscall)
 * must not be left running. Fire-and-forget: the caller has already
 * returned `null` by the time this runs, so nothing awaits it, and the
 * escalation timer is unref'd so it never keeps the process alive.
 */
function killLookupSubprocess(proc: SpawnedProc): void {
  try {
    proc.kill('SIGTERM');
  } catch {
    // Already gone -- fine, nothing left to escalate.
  }
  const escalation = setTimeout(() => {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Already gone -- fine.
    }
  }, LOOKUP_KILL_GRACE_MS);
  escalation.unref?.();
}

/** Sentinel distinguishing "the timer won the race" from a real stdout result (including the empty string). */
const TIMED_OUT = Symbol('lookup-subprocess-timed-out');

/**
 * Runs `args` via `spawnImpl` (default `Bun.spawn`), reads its stdout, and
 * bounds the whole read-plus-exit cycle by `timeoutMs`. On timeout, kills
 * the subprocess (escalating to SIGKILL if it ignores SIGTERM, see {@link
 * killLookupSubprocess}) and returns `null` immediately -- the same "could
 * not determine" signal every other internal failure mode here already
 * folds into -- rather than letting a stuck `id` / `getent` / `dscl` call
 * hang this function's caller forever.
 *
 * The read-and-exit sequence is RACED against the timer, not awaited
 * sequentially with the timer only killing as a side effect: `kill()`
 * terminates the process, but if the process is stuck in a way that
 * doesn't respond to signals at all (or the kill itself has not yet taken
 * effect), `proc.exited` can still fail to settle before `timeoutMs` has
 * elapsed. Racing means this function's own return is bounded by
 * `timeoutMs` regardless of whether (or how slowly) the kill actually
 * lands -- cleanup of the subprocess happens in the background via
 * `killLookupSubprocess`, never blocking the return.
 */
async function readLookupStdoutBounded(args: string[], opts: LookupSubprocessOpts = {}): Promise<string | null> {
  const { timeoutMs = LOOKUP_SUBPROCESS_TIMEOUT_MS, spawnImpl = Bun.spawn } = opts;
  const proc = spawnImpl(args, { stdout: 'pipe', stderr: 'ignore' });

  const readAndExit = (async () => {
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return stdout;
  })();
  // `Promise.race` below does not count as "handling" the LOSING promise --
  // if this loses the race and later rejects (e.g. `proc.exited` rejecting
  // after a kill), this standalone `.catch()` is what keeps that from
  // surfacing as an unhandled rejection.
  readAndExit.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });

  try {
    const result = await Promise.race([readAndExit, timeout]);
    if (result === TIMED_OUT) {
      killLookupSubprocess(proc);
      return null;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Look up the OS user (uid + home directory) for the given username.
 * Returns null when the user does not exist, the platform is unsupported,
 * or a spawned lookup subprocess did not exit within
 * {@link LOOKUP_SUBPROCESS_TIMEOUT_MS} (bounded via {@link
 * readLookupStdoutBounded}). Never rejects: all internal failure modes
 * (unsupported platform, `dscl` / `id` / `getent` failures or timeouts) are
 * caught and folded into a `null` result. This is a property of THIS
 * implementation, not something the `LookupOsUserFn` type enforces for
 * other implementations -- see that type's JSDoc.
 *
 * `opts` is a test-only seam (`timeoutMs` / `spawnImpl`) and is not part of
 * the `LookupOsUserFn` signature -- every call site that threads this
 * function through as a `LookupOsUserFn` simply never supplies it.
 */
export async function lookupOsUser(username: string, opts: LookupSubprocessOpts = {}): Promise<OsUserInfo | null> {
  const platform = os.platform();

  try {
    if (platform === 'darwin') {
      return await lookupMacOsUser(username, opts);
    } else if (platform === 'linux') {
      return await lookupLinuxUser(username, opts);
    }
    return null;
  } catch (err) {
    logger.error({ username, platform, err }, 'Failed to look up OS user');
    return null;
  }
}

async function lookupMacOsUser(username: string, opts: LookupSubprocessOpts = {}): Promise<OsUserInfo | null> {
  try {
    const uidResult = await readLookupStdoutBounded(['dscl', '.', '-read', `/Users/${username}`, 'UniqueID'], opts);
    if (uidResult === null) return null;

    const homeResult = await readLookupStdoutBounded(['dscl', '.', '-read', `/Users/${username}`, 'NFSHomeDirectory'], opts);
    if (homeResult === null) return null;

    const uidMatch = uidResult.match(/UniqueID:\s*(\d+)/);
    const homeMatch = homeResult.match(/NFSHomeDirectory:\s*(.+)/);

    if (!uidMatch || !homeMatch) return null;

    return {
      uid: parseInt(uidMatch[1], 10),
      homeDir: homeMatch[1].trim(),
    };
  } catch {
    return null;
  }
}

async function lookupLinuxUser(username: string, opts: LookupSubprocessOpts = {}): Promise<OsUserInfo | null> {
  try {
    const result = await readLookupStdoutBounded(['id', '-u', username], opts);
    if (result === null) return null;

    const uid = parseInt(result.trim(), 10);
    if (isNaN(uid)) return null;

    const homeResult = await readLookupStdoutBounded(['getent', 'passwd', username], opts);
    if (homeResult === null) return null;

    const fields = homeResult.trim().split(':');
    // passwd format: username:x:uid:gid:gecos:home:shell
    if (fields.length < 6) return null;

    return { uid, homeDir: fields[5] };
  } catch {
    return null;
  }
}
