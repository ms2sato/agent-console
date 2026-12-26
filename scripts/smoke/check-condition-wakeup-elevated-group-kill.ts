#!/usr/bin/env bun
/**
 * Tier-2 smoke for the elevated process-group kill of a conditional
 * wakeup's condition-check (Issue #2393).
 *
 * Drives the REAL production `ConditionalWakeupManager` (real
 * `spawnAsUser`, `discoverElevatedPgid`, `killProcessGroupAsUser`,
 * `isProcessGroupAliveAsUser`) against a REAL second OS user, with
 * `AUTH_MODE=multi-user` forced on so the elevated login-shell path actually
 * runs. The condition script is `echo $$; sleep 300 & echo $!; wait` -- a
 * shell that backgrounds a grandchild, printing its own pid first (read from
 * inside the shell, not from the server's tracked wrapper pid -- see
 * `parsePids`). Signalling only the shell (the pre-fix shape)
 * leaves the grandchild running. This is the same shape
 * `conditional-wakeup-manager-real-process.test.ts` exercises on the
 * DIRECT branch (a plain `bun test` process, no second OS user); this
 * smoke is its elevated-branch counterpart.
 *
 * What this smoke asserts (default mode):
 *   - The backgrounded grandchild `sleep` shares the shell's group
 *     (pgid === shell pid): the group leader was created inside the
 *     elevated login shell as the target user.
 *   - After `deleteWakeup`, the grandchild is gone within a few seconds.
 *   - Negative control: an unrelated `sleep` of the same user, outside the
 *     group, is still alive afterwards (the group signal is not a
 *     name-based or user-wide kill).
 *
 * A second, default-mode scenario covers a NATURAL exit: a check that runs
 * `exit 0`, with no grandchild. Once the elevation wrapper has exited its
 * children cannot be walked, so the manager must make 0 elevated
 * calls, and a `deleteWakeup` issued as the condition reports true must
 * return in under 1 s. It uses the real `spawnAsUser` unwrapped (the
 * first scenario's output reader would lock stdout and keep the check from
 * ever completing). The process group itself is not verified on this path.
 * With `<target-user>` equal to the current user the direct branch runs and
 * this scenario proves nothing about elevation.
 *
 * `--expect-leak` is the polarity mode. It builds the manager with a spawn
 * seam that strips `newProcessGroup` (the pre-fix shape) and asserts the
 * grandchild SURVIVES `deleteWakeup` -- i.e. that this apparatus reaches
 * the defect. A run that does not leak is a polarity failure, never
 * tolerated.
 *
 * Liveness is read from `/proc/<pid>/stat` and a zombie counts as gone: in a
 * container without an init reaper an exited grandchild stays `<defunct>`
 * forever, and a bare `/proc/<pid>` existence check would call it alive.
 *
 * Usage:
 *   bun scripts/smoke/check-condition-wakeup-elevated-group-kill.ts <target-user> [--expect-leak]
 *
 * Requirements: elevation privilege for <target-user> (a real OS user with a
 * login shell). Passing the CURRENT process user runs the degenerate direct
 * branch (a detached group signalled with a negative pid): everything except
 * the cross-user boundary.
 *
 * Exit codes: 0 all assertions passed; 1 an assertion failed; 2 bad usage or
 * a phase exceeded its bounded deadline (environment problem).
 */

import './_env.js';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import { spawnAsUser, killAsUser, runAsUser, type SpawnAsUserFn } from '../../packages/server/src/services/privilege-elevation.js';
import { ConditionalWakeupManager, PROCESS_TREE_TERMINATION_BOUND_MS } from '../../packages/server/src/services/conditional-wakeup-manager.js';

const KILL_AS_USER_TIMEOUT_MS = 10_000;
const PHASE_TIMEOUT_MS = 20_000;
/** The AC's bound: the grandchild must be gone this soon after deleteWakeup. */
const GROUP_KILL_DEADLINE_MS = 2_000;
/** A delete right after an elevated natural exit must not wait on anything. */
const NATURAL_EXIT_DELETE_DEADLINE_MS = 1_000;
/** Below `MIN_INTERVAL_SECONDS` the manager itself would reject the wakeup; the interval never actually fires -- the check is driven directly. */
const WAKEUP_INTERVAL_SECONDS = 30;

class ProbeTimeoutError extends Error {}

const failures: string[] = [];
let passes = 0;
const expect = (cond: boolean, label: string, detail?: string): void => {
  if (cond) {
    console.log(`  OK    ${label}`);
    passes++;
  } else {
    console.error(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
    failures.push(label);
  }
};

/** Alive = /proc/<pid>/stat exists and its state is not Z (zombie) or X (dead). */
export function procLive(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return false;
  }
  const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
  return state !== 'Z' && state !== 'X';
}

async function waitUntilGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!procLive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !procLive(pid);
}

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = PHASE_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new ProbeTimeoutError(`${what} did not happen within ${timeoutMs}ms`);
}

/**
 * Parse the shell's own pid and the grandchild's pid from
 * "echo $$; sleep 300 & echo $!; wait"'s two output lines. The shell's own
 * pid is read from INSIDE the shell (`$$`), not from the wrapper's
 * `subprocess.pid` the server tracks -- under elevation those differ
 * (the server's pid is the elevation wrapper's; `discoverElevatedPgid`
 * walks its descendants to find the real group leader), so comparing the
 * discovered pgid against `subprocess.pid` would not mean what it claims to.
 */
export function parsePids(output: string): { shellPid: number; grandchildPid: number } | undefined {
  const nums = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+$/.test(l))
    .map(Number);
  return nums.length >= 2 ? { shellPid: nums[0]!, grandchildPid: nums[1]! } : undefined;
}

/**
 * `reader.read()`, time-bounded against `deadline`: a deadline check made
 * only BEFORE calling `read()` cannot catch a single `read()` call that
 * itself never resolves (a stalled stream) -- the loop would block forever
 * on that one await, never reaching the next deadline check. Racing the
 * read against a timer closes that gap.
 *
 * On timeout, the pending read is cancelled (so the stream's own read lock
 * is released rather than left held by a read that will never settle) and,
 * when `cleanup` is given, the subprocess behind the stalled stream is
 * killed -- without this, a stalled read throws `ProbeTimeoutError` while
 * leaving its already-spawned (and, under elevation, cross-user) process
 * running for the rest of this smoke's life.
 */
async function readWithDeadline<T>(
  reader: { read(): Promise<T>; cancel?: (reason?: unknown) => Promise<void> },
  deadline: number,
  cleanup?: { kill(signal?: string | number): void; exited: Promise<number> },
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ProbeTimeoutError('control sleep pid line');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject FIRST, synchronously: `reader.cancel()` resolves the
          // pending `read()` with `{ done: true }`, which would otherwise
          // win this `Promise.race` against a `reject` issued only after
          // the cancel/cleanup awaits below, turning a real timeout into a
          // silent empty read instead of `ProbeTimeoutError`. The
          // cancel/cleanup below still run, best-effort, to release the
          // read lock and the subprocess.
          reject(new ProbeTimeoutError('control sleep pid line (stalled read)'));
          void (async () => {
            try {
              await reader.cancel?.();
            } catch {
              // already closed/cancelled; nothing to do
            }
            if (cleanup) {
              try {
                cleanup.kill('SIGKILL');
                await cleanup.exited;
              } catch {
                // best-effort: the process may already be gone
              }
            }
          })();
        }, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Spawn `exec sleep` outside any group of the manager; returns its pid.
 *
 * `onSpawned` is invoked with the live subprocess handle IMMEDIATELY after
 * `spawnAsUser` succeeds, before any attempt to parse its pid from stdout --
 * a parsing failure (the `throw` below, or `readWithDeadline`'s own timeout)
 * must not orphan an already-spawned process; the caller uses this callback
 * to register the handle for cleanup ahead of that risk.
 */
async function spawnControlSleep(
  username: string,
  onSpawned: (subprocess: Bun.Subprocess<'pipe', 'pipe', 'pipe'>) => void,
): Promise<number> {
  const { subprocess, stdin } = spawnAsUser({ username, command: 'echo $$; exec sleep 300' });
  onSpawned(subprocess);
  stdin.end();
  const reader = subprocess.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  const deadline = Date.now() + PHASE_TIMEOUT_MS;
  try {
    while (!buffered.includes('\n')) {
      const { value, done } = await readWithDeadline(reader, deadline, subprocess);
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const pid = Number(buffered.split('\n')[0]?.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`could not parse control sleep pid from ${JSON.stringify(buffered)}`);
  }
  return pid;
}

/**
 * An elevated check that exits on its own. `deleteWakeup` is issued from
 * inside the wakeup callback, so it always lands on a record that still
 * exists and awaits whatever termination the natural exit left pending.
 */
async function runNaturalExitScenario(targetUsername: string, degenerate: boolean): Promise<void> {
  // Carried on every line of this scenario's output: on the direct branch its
  // passes say nothing about elevation.
  const mode = degenerate ? '[direct branch, same user: NOT evidence about elevation]' : '[elevated]';

  // Every call through the seam, not only discovery: a natural exit under
  // elevation must run nothing as the target user.
  let elevatedCalls = 0;
  const countingRunAsUser: typeof runAsUser = (opts) => {
    elevatedCalls++;
    return runAsUser(opts);
  };

  let deleteElapsedMs: number | undefined;
  let deletedCount: number | undefined;
  let completionStatus: string | undefined;
  const manager = new ConditionalWakeupManager(
    async (info) => {
      completionStatus = info.status;
      const startedAt = Date.now();
      // The completed wakeup has already left the map, so the delete that can
      // still wait on its process tree is the session's.
      void manager.deleteWakeupsBySession(info.sessionId).then((count) => {
        deletedCount = count;
        deleteElapsedMs = Date.now() - startedAt;
      });
      return 'delivered';
    },
    spawnAsUser,
    undefined,
    undefined,
    null,
    undefined,
    {},
    { runAsUserImpl: countingRunAsUser },
  );

  try {
    console.log(`==> ${mode} natural exit: conditional wakeup check 'exit 0' as '${targetUsername}'`);
    const wakeup = await manager.createWakeup({
      sessionId: 'smoke-session',
      workerId: 'smoke-worker',
      intervalSeconds: WAKEUP_INTERVAL_SECONDS,
      conditionScript: 'exit 0',
      onTrueMessage: 'unused',
      requestUsername: targetUsername,
    });
    void manager['checkCondition'](wakeup.id);

    // Longer than the manager's termination bound, so that a delete which
    // waits out that bound fails the assertion below instead of timing out.
    const elapsed = await waitFor(
      () => deleteElapsedMs,
      'the condition reporting true and deleteWakeup returning',
      PHASE_TIMEOUT_MS + PROCESS_TREE_TERMINATION_BOUND_MS,
    );
    console.log(`  ${mode} session delete took ${elapsed}ms; elevated calls: ${elevatedCalls}`);
    // A blocked completion reaches the same callback without the script running.
    expect(
      completionStatus === 'completed_true',
      `${mode} the check completed because the script exited 0`,
      `status=${completionStatus}`,
    );
    expect(elevatedCalls === 0, `${mode} natural exit makes no elevated call`, `calls=${elevatedCalls}`);
    expect(
      deletedCount === 0,
      `${mode} the completed wakeup is no longer held when it reports`,
      `count=${deletedCount}`,
    );
    expect(
      elapsed < NATURAL_EXIT_DELETE_DEADLINE_MS,
      `${mode} a session delete right after a natural exit returns in under ${NATURAL_EXIT_DELETE_DEADLINE_MS}ms`,
      `took ${elapsed}ms`,
    );
  } finally {
    await manager.disposeAll();
  }
}

async function main(): Promise<void> {
  process.chdir('/');

  const args = process.argv.slice(2);
  const expectLeak = args.includes('--expect-leak');
  const targetUsername = args.find((a) => !a.startsWith('--'));
  if (!targetUsername) {
    console.error('usage: bun scripts/smoke/check-condition-wakeup-elevated-group-kill.ts <target-user> [--expect-leak]');
    process.exit(2);
  }

  process.env.AUTH_MODE = 'multi-user';
  const degenerate = targetUsername === os.userInfo().username;
  if (degenerate) {
    console.warn(
      `  WARN  target user '${targetUsername}' equals the server-process user; the direct (detached group)` +
        ' branch runs instead of the elevated one.',
    );
  }

  // `checkCondition` drains `subprocess.stdout`/`stderr` itself (production
  // behaviour, Issue #2353: unbounded-output protection), so the ONLY way
  // to observe the script's own output is to grab the reader before
  // returning the spawn result -- same technique
  // `conditional-wakeup-manager-real-process.test.ts` uses. This also means
  // production's own `drainAndDiscard(subprocess.stdout)` call later finds
  // the stream already locked and its `Promise.all` rejects; `stored.
  // currentProcess` is therefore left set (the success path that would
  // clear it is never reached), which is exactly the state `deleteWakeup`
  // needs to find a tree to terminate.
  let output = '';
  const captureSpawn: SpawnAsUserFn = (opts) => {
    // Pre-fix shape for the polarity mode: never ask for a process group,
    // so the manager signals only the wrapper pid, exactly as before the
    // fix (Issue #2393).
    const result = spawnAsUser(expectLeak ? { ...opts, newProcessGroup: false } : opts);
    (async () => {
      const reader = result.subprocess.stdout.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          output += decoder.decode(value, { stream: true });
        }
      } catch {
        // stream closed on kill; nothing to do
      }
    })();
    return result;
  };

  const manager = new ConditionalWakeupManager(async () => 'delivered', captureSpawn);

  let grandchildPid: number | undefined;
  let shellPid: number | undefined;
  let controlPid: number | undefined;
  // Registered as soon as `spawnControlSleep`'s own `spawnAsUser` call
  // succeeds (item 4a) -- if pid-parsing then fails, `controlPid` stays
  // `undefined` and the pid-keyed cleanup loop below can never reach this
  // process, but the handle itself still can.
  let controlSubprocess: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  let timedOut = false;

  try {
    console.log(`==> control sleep as '${targetUsername}' (outside the group)`);
    controlPid = await spawnControlSleep(targetUsername, (subprocess) => {
      controlSubprocess = subprocess;
    });
    console.log(`  control sleep pid: ${controlPid}`);

    console.log(
      `==> conditional wakeup check as '${targetUsername}': shell that backgrounds a grandchild ` +
        `(elevated: ${!degenerate}, expect-leak: ${expectLeak})`,
    );
    const wakeup = await manager.createWakeup({
      sessionId: 'smoke-session',
      workerId: 'smoke-worker',
      intervalSeconds: WAKEUP_INTERVAL_SECONDS,
      conditionScript: 'echo $$; sleep 300 & echo $!; wait',
      onTrueMessage: 'unused',
      requestUsername: targetUsername,
    });

    // Drive the check directly, the same private-method access
    // `conditional-wakeup-manager.test.ts` and its real-process sibling
    // use for this exact class -- fire-and-forget, since the shell's own
    // `wait` never resolves on its own.
    void manager['checkCondition'](wakeup.id);

    const pids = await waitFor(() => parsePids(output), 'the shell and grandchild pid lines');
    shellPid = pids.shellPid;
    grandchildPid = pids.grandchildPid;
    console.log(`  shell pid: ${shellPid}, grandchild sleep pid: ${grandchildPid}`);
    expect(procLive(grandchildPid), 'grandchild is alive before deleteWakeup');
    expect(procLive(controlPid), 'control sleep is alive before deleteWakeup');

    const pgidResult = await runAsUser({
      username: targetUsername,
      command: `ps -o pgid= -p ${grandchildPid}`,
      cwd: '/',
      timeoutMs: KILL_AS_USER_TIMEOUT_MS,
    });
    // Validate the probe itself before trusting its output: `Number('')`
    // is `0`, so an empty/failed probe could otherwise silently "validate"
    // the polarity condition (`grandchildPgid !== shellPid`) in
    // `--expect-leak` mode without the probe having told us anything real.
    const pgidProbeSucceeded =
      !pgidResult.timedOut && pgidResult.exitCode === 0 && pgidResult.stdout.trim().length > 0;
    const grandchildPgid = pgidProbeSucceeded ? Number(pgidResult.stdout.trim()) : NaN;
    const pgidProbeValid = pgidProbeSucceeded && Number.isInteger(grandchildPgid) && grandchildPgid > 0;
    expect(
      pgidProbeValid,
      'pgid probe succeeded and returned a positive integer',
      `exitCode=${pgidResult.exitCode} timedOut=${pgidResult.timedOut} stdout=${JSON.stringify(pgidResult.stdout)}`,
    );
    if (pgidProbeValid) {
      if (expectLeak) {
        expect(
          grandchildPgid !== shellPid,
          'pre-fix shape: the shell does not lead a group of its own',
          `pgid=${grandchildPgid} shell=${shellPid}`,
        );
      } else {
        expect(
          grandchildPgid === shellPid,
          'the shell leads its own group and the grandchild is in it (pgid === shell pid)',
          `pgid=${grandchildPgid} shell=${shellPid}`,
        );
      }
    }
    // Else: the probe-validity assertion above already recorded the
    // failure; comparing against an unusable pgid would only add a
    // second, derivative failure for the same root cause.

    console.log('==> deleteWakeup');
    const deleted = await manager.deleteWakeup(wakeup.id);
    expect(deleted, 'deleteWakeup reports the wakeup was found and removed');
    const gone = await waitUntilGone(grandchildPid, GROUP_KILL_DEADLINE_MS);
    if (expectLeak) {
      expect(!gone, 'POLARITY: the grandchild survives deleteWakeup in the pre-fix shape (defect reproduced)');
    } else {
      expect(gone, `grandchild is gone within ${GROUP_KILL_DEADLINE_MS}ms of deleteWakeup`, `pid=${grandchildPid} still live`);
    }

    expect(procLive(controlPid), 'negative control: the sleep outside the group is still alive');

    if (!expectLeak) await runNaturalExitScenario(targetUsername, degenerate);
  } catch (err) {
    if (err instanceof ProbeTimeoutError) {
      timedOut = true;
      console.error('PROBE TIMEOUT:', err.message);
    } else {
      console.error('PROBE ERROR:', err instanceof Error ? (err.stack ?? err.message) : String(err));
      failures.push('unexpected exception during smoke run');
    }
  } finally {
    console.log('==> cleanup (SIGKILL of any surviving tracked pids, verified)');
    // Each cleanup operation below is independently try/caught: a failure
    // in one (disposeAll, the orphaned-handle fallback, or any single
    // killAsUser call) must not skip the rest -- otherwise one failing
    // step leaks every process after it in this block.
    try {
      await manager.disposeAll();
    } catch (err) {
      console.error('  cleanup: manager.disposeAll() failed:', err instanceof Error ? err.message : String(err));
      failures.push('cleanup: manager.disposeAll() failed');
    }

    // `controlSubprocess` is set only when `controlPid` was never
    // successfully parsed (item 4a) -- the loop below is keyed by pid and
    // cannot reach this process any other way.
    if (controlPid === undefined && controlSubprocess !== undefined) {
      try {
        controlSubprocess.kill('SIGKILL');
        await controlSubprocess.exited;
      } catch (err) {
        console.error('  cleanup: control subprocess kill failed:', err instanceof Error ? err.message : String(err));
        failures.push('cleanup: control subprocess kill failed');
      }
    }

    for (const pid of [shellPid, grandchildPid, controlPid]) {
      if (pid === undefined) continue;
      try {
        if (!procLive(pid)) continue;
        const r = await killAsUser(pid, 'SIGKILL', targetUsername, { timeoutMs: KILL_AS_USER_TIMEOUT_MS });
        if (r.timedOut || r.exitCode !== 0) {
          console.warn(`  cleanup: killAsUser non-success for pid=${pid} (exit=${r.exitCode}, stderr=${r.stderr})`);
        }
        expect(await waitUntilGone(pid, 3_000), `cleanup left no surviving process for pid=${pid}`);
      } catch (err) {
        console.error(`  cleanup: killAsUser/wait failed for pid=${pid}:`, err instanceof Error ? err.message : String(err));
        failures.push(`cleanup: killAsUser/wait failed for pid=${pid}`);
      }
    }
  }

  console.log();
  if (timedOut) {
    console.error('PROBE TIMED OUT: a phase exceeded its deadline (environment problem, not an assertion failure)');
    process.exit(2);
  }
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} assertion(s) failed`);
    process.exit(1);
  }
  console.log(`PASSED: ${passes} assertion(s) passed`);
  process.exit(0);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('PROBE FAILED (uncaught):', err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(2);
  });
}
