import { describe, it, expect } from 'bun:test';
import * as path from 'node:path';
import { parseArgs, waitForStableOwner } from '../check-shared-account-binding.js';

/**
 * `scripts/smoke/check-shared-account-binding.ts` has one pure, exported
 * function (`parseArgs`) -- everything else runs inline at `main()` time
 * against a real disposable `AppContext` and real elevation, so it can only
 * be exercised by actually running the script, not by importing and
 * unit-testing a function (same shape as `check-embedded-agent-elevation.ts`'s
 * own sibling test).
 *
 * `parseArgs` is pure on the success paths (no `process.exit`), so those are
 * imported and asserted directly; the usage-error paths call
 * `process.exit(2)` before any env mutation or spawn, so they are exercised
 * as a real subprocess, mirroring `check-embedded-agent-elevation.test.ts`'s
 * `--auth-mode` usage-error table.
 */
describe('check-shared-account-binding smoke: argv parsing', () => {
  it('parses two positionals', () => {
    expect(parseArgs(['alice', 'bob'])).toEqual({
      accountAUsername: 'alice',
      accountBUsername: 'bob',
    });
  });

  it('tolerates a leading -- separator (the `bun script -- <args>` form the sibling smokes accept)', () => {
    expect(parseArgs(['--', 'alice', 'bob'])).toEqual({
      accountAUsername: 'alice',
      accountBUsername: 'bob',
    });
  });

  it.each([
    [[], 'missing <account-A-username> and/or <account-B-username>'],
    [['alice'], 'missing <account-A-username> and/or <account-B-username>'],
    [['alice', 'bob', 'carol'], 'unexpected extra argument(s): carol'],
    [['alice', 'bob', '--bogus'], 'unknown flag: --bogus'],
  ])('exits 2 with a usage error for argv %j (before any spawn or env mutation)', (argv, expectedError) => {
    const scriptPath = path.join(import.meta.dir, '../check-shared-account-binding.ts');
    const proc = Bun.spawnSync([process.execPath, scriptPath, ...argv], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(proc.exitCode).toBe(2);
    const stderrText = proc.stderr.toString();
    expect(stderrText).toContain(`error: ${expectedError}`);
    expect(stderrText).toContain(
      'usage: bun scripts/smoke/check-shared-account-binding.ts <account-A-username> <account-B-username>',
    );
    expect(stderrText).not.toContain('PROBE ERROR');
  });
});

describe('waitForStableOwner', () => {
  it('returns the owner once two consecutive readings agree', async () => {
    let n = 0;
    const readings = ['root', 'acct-a', 'acct-a', 'acct-a'];
    const owner = await waitForStableOwner(1, 2_000, () => readings[Math.min(n++, readings.length - 1)], 5);
    expect(owner).toBe('acct-a');
  });

  // POLARITY: before the fix this returned the LAST sample ('acct-b') on timeout,
  // reporting an owner that never stabilised as if it were stable.
  it('returns undefined, not the last sample, when the owner never stabilises', async () => {
    let n = 0;
    const owner = await waitForStableOwner(1, 200, () => (n++ % 2 === 0 ? 'acct-a' : 'acct-b'), 5);
    expect(owner).toBeUndefined();
  });

  it('returns undefined when no owner can be read at all', async () => {
    expect(await waitForStableOwner(1, 100, () => undefined, 5)).toBeUndefined();
  });
});
