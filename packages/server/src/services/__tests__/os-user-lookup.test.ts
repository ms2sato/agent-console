/**
 * Tests for the standalone OS user lookup helper.
 *
 * The helper shells out via `Bun.spawn` to platform-native tools
 * (`dscl` on macOS, `id`/`getent` on Linux). These tests exercise
 * "doesn't crash on unknown user" behavior using a clearly fake
 * username; the production code is expected to resolve to null
 * without throwing on any platform.
 *
 * Detailed Bun.spawn argument-shape coverage lives in
 * `user-mode.test.ts` ("MultiUserMode" suite).
 */
import { describe, it, expect } from 'bun:test';
import * as os from 'os';
import * as crypto from 'crypto';
import { lookupOsUser, type LookupOsUserFn, type OsUserInfo } from '../os-user-lookup.js';

const platform = os.platform();
const isSupported = platform === 'darwin' || platform === 'linux';

describe('lookupOsUser', () => {
  it('is exported as a callable function', () => {
    expect(typeof lookupOsUser).toBe('function');
  });

  it('matches the LookupOsUserFn signature', () => {
    // Compile-time assertion: assignability of `lookupOsUser` to `LookupOsUserFn`
    // is the actual check; the `_assignable` reference forces TS to evaluate it
    // even though the value isn't used at runtime.
    const _assignable: LookupOsUserFn = lookupOsUser;
    expect(_assignable).toBe(lookupOsUser);
  });

  // Skip on unsupported platforms — the function returns null without
  // shelling out, so there is no behavior worth asserting.
  it.skipIf(!isSupported)('returns null for an unknown user without throwing', async () => {
    const fakeUsername = `nonexistent-user-${crypto.randomBytes(8).toString('hex')}-zzz`;

    const result: OsUserInfo | null = await lookupOsUser(fakeUsername);
    expect(result).toBeNull();
  });

  // Explicit contract check backing the "never rejects" claim documented on
  // `LookupOsUserFn`'s JSDoc (Issue #1034): the built-in implementation
  // resolves (never rejects) even for a username that resolves to no OS
  // account. Callers accepting an injectable `LookupOsUserFn` must not
  // assume this holds for OTHER implementations -- see that type's JSDoc.
  it.skipIf(!isSupported)('resolves rather than rejects, even for an unknown user', async () => {
    const fakeUsername = `nonexistent-user-${crypto.randomBytes(8).toString('hex')}-zzz`;

    await expect(lookupOsUser(fakeUsername)).resolves.toBeNull();
  });

  // Issue #2356 CodeRabbit follow-up: `lookupLinuxUser` / `lookupMacOsUser`
  // used to await a spawned `id` / `getent` / `dscl` subprocess with no
  // bound at all. A stuck account backend hung `lookupOsUser` forever,
  // which on the `hookCallerContextFromOriginSession` -> pause path blocks
  // `SessionManager.pauseSession` after it has already stopped the worker.
  // `spawnImpl` (a test-only seam, not part of `LookupOsUserFn`'s public
  // contract) lets this test substitute a real, never-exiting subprocess
  // for the real `id`/`getent`/`dscl` call WITHOUT depending on platform
  // (the fake ignores whatever argv `lookupOsUser` built and always spawns
  // a long `sleep` instead), so this test runs on both supported platforms.
  it.skipIf(!isSupported)('a spawned lookup subprocess that never exits resolves to null within the bound, not forever', async () => {
    const neverExitingSpawn = ((_args: string[], _opts?: unknown) =>
      Bun.spawn(['sleep', '100'], { stdout: 'pipe', stderr: 'ignore' })) as typeof Bun.spawn;

    const start = Date.now();
    const result = await lookupOsUser('whoever', { timeoutMs: 100, spawnImpl: neverExitingSpawn });
    const elapsed = Date.now() - start;

    expect(result).toBeNull();
    // Well within the 100ms bound plus generous scheduling margin -- nowhere
    // close to the real `sleep 100`'s 100-SECOND duration, proving the
    // subprocess was actually killed rather than merely abandoned.
    expect(elapsed).toBeLessThan(5_000);
  }, 10_000);

  // CodeRabbit follow-up: SIGTERM alone does not guarantee the subprocess
  // actually goes away -- a child that traps or ignores it would otherwise
  // be left running (unresponsive, but alive) after this function already
  // returned `null`. This test substitutes a real child that explicitly
  // ignores SIGTERM (`trap '' TERM`) for the platform lookup command, the
  // same `spawnImpl` seam the sibling test above uses, and checks BOTH
  // halves: the bounded return (a), and that the child is genuinely gone
  // afterward via a real liveness poll (b) -- not merely that `kill()` was
  // called.
  it.skipIf(!isSupported)(
    'a spawned lookup subprocess that TRAPS/ignores SIGTERM still resolves to null within the bound, ' +
      'and the child is actually gone afterward (not merely unresponsive-but-alive)',
    async () => {
      let spawnedProc: ReturnType<typeof Bun.spawn> | undefined;
      // CodeRabbit follow-up: `exec` replaces the trapping shell's own
      // process image with `sleep` (POSIX preserves an already-ignored
      // signal disposition across `exec`), so there is exactly ONE process
      // to track and clean up below -- no separate "does cleanup also need
      // to reach the descendant shell" question for this fixture.
      const sigtermIgnoringSpawn = ((_args: string[], _opts?: unknown) => {
        spawnedProc = Bun.spawn(['sh', '-c', "trap '' TERM; exec sleep 100"], { stdout: 'pipe', stderr: 'ignore' });
        return spawnedProc;
      }) as typeof Bun.spawn;

      try {
        const start = Date.now();
        const result = await lookupOsUser('whoever', { timeoutMs: 100, spawnImpl: sigtermIgnoringSpawn });
        const elapsed = Date.now() - start;

        // (a) Bounded return -- doesn't hang waiting for an exit that SIGTERM
        // alone will never produce from this child.
        expect(result).toBeNull();
        expect(elapsed).toBeLessThan(5_000);

        // (b) The child is ACTUALLY gone, not just unresponsive-but-alive --
        // poll past the SIGKILL escalation grace rather than trusting the
        // bounded return alone to mean the process is gone.
        expect(spawnedProc).toBeDefined();
        const pid = spawnedProc!.pid;
        const isAlive = (): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (err) {
            return (err as NodeJS.ErrnoException).code === 'EPERM';
          }
        };
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline && isAlive()) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(isAlive()).toBe(false);
      } finally {
        // Independent of whether the production code under test already
        // reaped this fixture: if an assertion above throws before the
        // liveness poll finishes, the fixture must not leak regardless.
        if (spawnedProc) {
          try {
            spawnedProc.kill('SIGKILL');
          } catch {
            // Already gone -- fine.
          }
          await spawnedProc.exited;
        }
      }
    },
    10_000,
  );
});
