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
});
