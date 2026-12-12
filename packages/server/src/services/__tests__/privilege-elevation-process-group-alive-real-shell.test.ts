/**
 * Runs the real shell command string `isProcessGroupAliveAsUser` builds
 * against a REAL `sh` process and a REAL process group, under plain,
 * non-elevated `/bin/sh` -- so the dash `-0`-before-`--`-before-negative-number
 * misparse (see `isProcessGroupAliveAsUser`'s own doc comment) is observed on
 * a real shell rather than inferred from the unit test's mocked
 * `runAsUserImpl`. The Tier-2 container smoke
 * (`check-condition-wakeup-elevated-group-kill.ts`) caught this for the
 * elevated branch; this file closes the gap for CI by reproducing it
 * unelevated, under this host's own `/bin/sh`.
 *
 * Real-fs placement: a real process group needs a real `setsid`-created
 * session, which memfs cannot simulate, so this file runs in the second
 * (real-fs) `bun test` invocation (`package.json`) and calls `assertRealFs`
 * first.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import {
  isProcessGroupAliveAsUser,
  probeProcessGroupAsUser,
  type RunAsUserOpts,
  type RunAsUserResult,
  type runAsUser,
} from '../privilege-elevation.js';

/**
 * Runs `command` with a real, unelevated `dash -c` and returns its exit
 * code. Explicitly `dash`, not `sh` -- the whole point of this file is the
 * `dash`-specific `kill` builtin misparse (see this file's own header
 * comment), so trusting whatever `/bin/sh` happens to resolve to on a given
 * host would make the test's result depend on host configuration rather
 * than on the shell this file claims to exercise.
 */
async function runRealShell(command: string): Promise<number> {
  const proc = Bun.spawn(['dash', '-c', command], { stdout: 'ignore', stderr: 'ignore' });
  return await proc.exited;
}

/**
 * Captures the exact command string `isProcessGroupAliveAsUser` builds,
 * without actually running it through `runAsUser` -- elevation stays out of
 * scope for this file, only the command SHAPE is under test here.
 */
async function builtCommandFor(pgid: number): Promise<string> {
  let captured: string | undefined;
  const impl = (async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
    captured = opts.command;
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
  }) as typeof runAsUser;
  await isProcessGroupAliveAsUser(pgid, null, { runAsUserImpl: impl });
  if (captured === undefined) {
    throw new Error('isProcessGroupAliveAsUser never called runAsUserImpl');
  }
  return captured;
}

// `setsid` is a Linux (util-linux) program, same skip convention as the
// sibling `spawnAsUser elevated delivery` describe in
// `privilege-elevation-cwd-real-shell.test.ts`. `dash` is required too, now
// that `runRealShell` spawns it explicitly rather than trusting `/bin/sh`'s
// resolution -- a graceful skip, not a failure, on a host without it.
describe.skipIf(Bun.which('setsid') === null || Bun.which('dash') === null)(
  'isProcessGroupAliveAsUser command, in a real shell, unelevated',
  () => {
  let groupLeader: Bun.Subprocess<'ignore', 'pipe', 'ignore'>;
  let pgid: number;

  // A FRESH group leader per test (beforeEach/afterEach, not
  // beforeAll/afterAll): the "fails once the group has actually exited"
  // test kills its own group leader. Sharing one group leader across both
  // tests made the "live process group" test's result depend on test
  // ORDER -- under `--randomize`, if the kill-the-group test ran first,
  // the "live" test would observe an already-dead group and fail, a false
  // negative unrelated to the command shape under test.
  beforeEach(async () => {
    await assertRealFs('privilege-elevation-process-group-alive-real-shell');
    groupLeader = Bun.spawn(['setsid', 'sh', '-c', 'echo $$; exec sleep 60'], { stdout: 'pipe', stderr: 'ignore' });
    // Only the first line is read; the stream stays open for the rest of
    // the process's life (it `exec`s into `sleep`, which inherits the same
    // fd), so draining it to completion via `new Response(...).text()`
    // would block until the process exits.
    const reader = groupLeader.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      while (!buffered.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    pgid = Number(buffered.trim());
    if (!Number.isInteger(pgid) || pgid <= 0) {
      throw new Error(`setsid did not print a usable pid: ${JSON.stringify(buffered)}`);
    }
  });

  afterEach(async () => {
    if (!groupLeader.killed) {
      groupLeader.kill('SIGKILL');
      await groupLeader.exited;
    }
  });

  it('kill -0 -- -<pgid> (the pre-fix form) fails under /bin/sh; kill -s 0 -- -<pgid> (the fix) succeeds against the same live group', async () => {
    // Positive control: the group is actually alive right now, and this is
    // really the command the production function builds.
    const builtCommand = await builtCommandFor(pgid);
    expect(builtCommand).toBe(`kill -s 0 -- -${pgid}`);

    const newFormExit = await runRealShell(builtCommand);
    expect(newFormExit).toBe(0);

    // The pre-fix form, against the SAME live group. No production function
    // builds this shape anymore (it was fixed in place, not branched), so it
    // is written out explicitly here as the polarity comparison.
    const oldFormExit = await runRealShell(`kill -0 -- -${pgid}`);
    expect(oldFormExit).not.toBe(0);
  });

  it('probeProcessGroupAsUser tells a live group from an ended one by what the real shell says', async () => {
    const dash = (async (opts: RunAsUserOpts): Promise<RunAsUserResult> => {
      const proc = Bun.spawn(['dash', '-c', opts.command], { stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode, timedOut: false, cwdFailed: false };
    }) as typeof runAsUser;

    expect(await probeProcessGroupAsUser(pgid, null, { runAsUserImpl: dash })).toEqual({ state: 'alive' });

    groupLeader.kill('SIGKILL');
    await groupLeader.exited;
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await probeProcessGroupAsUser(pgid, null, { runAsUserImpl: dash })).toEqual({ state: 'gone' });
  });

  it('kill -s 0 -- -<pgid> fails once the group has actually exited', async () => {
    groupLeader.kill('SIGKILL');
    await groupLeader.exited;
    // Give the kernel a moment to fully release the pgid.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const builtCommand = await builtCommandFor(pgid);
    expect(builtCommand).toBe(`kill -s 0 -- -${pgid}`);
    const exitCode = await runRealShell(builtCommand);
    expect(exitCode).not.toBe(0);
  });
});
