import { describe, it, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  decideUserNamespacePrecheck,
  probeUserNamespaceCapability,
  USER_NAMESPACE_SKIP_MESSAGE,
  USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT,
} from '../check-asrt-docker-socket-and-git-protection.js';

/**
 * Pure-function tests for `check-asrt-docker-socket-and-git-protection.ts`'s
 * container precheck (owner decision, 2026-11-30; Task 0 Q1; the
 * bwrap-absent branch is Issue #2362). Never runs `main()`'s
 * billable/elevation path -- no `AppContext`, no real `srt` spawn, no real
 * `bwrap` probe. This is the Q13 "proxy verification" discipline: it
 * verifies the DECISION (proceed vs. SKIP, and which message) in isolation
 * from the real probe that produces its input, because this host's own
 * `bwrap --unshare-user` always succeeds AND this host has `bwrap`
 * installed -- a test that shelled out for real could never exercise
 * either SKIP branch directly (each is specifically the behaviour of an
 * environment this test host is not).
 */
describe('check-asrt-docker-socket-and-git-protection smoke: decideUserNamespacePrecheck', () => {
  it("probe outcome 'ok' -> proceed: true, with an affirmative message", () => {
    const decision = decideUserNamespacePrecheck('ok');
    expect(decision.proceed).toBe(true);
    expect(decision.message).toContain('user-namespace probe OK');
    expect(decision.message).not.toBe(USER_NAMESPACE_SKIP_MESSAGE);
    expect(decision.message).not.toBe(USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT);
  });

  it("probe outcome 'denied' -> proceed: false, with the exact fixed SKIP message", () => {
    const decision = decideUserNamespacePrecheck('denied');
    expect(decision.proceed).toBe(false);
    expect(decision.message).toBe(USER_NAMESPACE_SKIP_MESSAGE);
  });

  it("probe outcome 'absent' -> proceed: false, with the exact fixed bwrap-absent SKIP message (Issue #2362)", () => {
    const decision = decideUserNamespacePrecheck('absent');
    expect(decision.proceed).toBe(false);
    expect(decision.message).toBe(USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT);
  });

  it('the two fixed SKIP messages are distinct and match the literal text a future reader would grep container logs for', () => {
    expect(USER_NAMESPACE_SKIP_MESSAGE).toBe('SKIP: container cannot create user namespaces (Task 0 Q1)');
    expect(USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT).toBe(
      'SKIP: bwrap is not installed in this environment -- cannot probe user-namespace capability (Task 0 Q1)',
    );
    expect(USER_NAMESPACE_SKIP_MESSAGE).not.toBe(USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT);
  });
});

/**
 * `probeUserNamespaceCapability` tests with an INJECTED `spawnSync`, so the
 * 'absent' branch is exercised without needing a real missing `bwrap`
 * binary (this host has one -- see the module header's measurement).
 */
describe('check-asrt-docker-socket-and-git-protection smoke: probeUserNamespaceCapability (injected spawnSync)', () => {
  it("spawnSync throwing a real ENOENT (code: 'ENOENT', measured against Bun's own shape) -> 'absent', never throws", () => {
    // `code: 'ENOENT'` is what Bun actually sets on this error (measured on
    // this host: `Bun.spawnSync(['this-does-not-exist-xyz'])` throws an
    // Error with `.code === 'ENOENT'`) -- the injected error must carry it,
    // or this test does not exercise the real discriminator the fix reads.
    const enoentError = Object.assign(new Error('Executable not found in $PATH: "bwrap"'), { code: 'ENOENT' });
    const throwingSpawnSync = (() => {
      throw enoentError;
    }) as unknown as typeof Bun.spawnSync;
    expect(probeUserNamespaceCapability(throwingSpawnSync)).toBe('absent');
  });

  it("spawnSync throwing a non-ENOENT error (e.g. EACCES on a noexec mount) -> rethrows, never 'absent' (CodeRabbit finding, PR #2363)", () => {
    // Before this fix, ANY exception from spawnSync -- not just a genuinely
    // missing binary -- was folded into 'absent' and reported as a SKIP.
    // That hid a real environment failure (e.g. bwrap present but refused
    // execution by a noexec mount) behind "bwrap is not installed", when it
    // should surface as the harder "could not run at all" failure instead.
    const eaccesError = Object.assign(new Error('EACCES: permission denied, spawn bwrap'), { code: 'EACCES' });
    const throwingSpawnSync = (() => {
      throw eaccesError;
    }) as unknown as typeof Bun.spawnSync;
    expect(() => probeUserNamespaceCapability(throwingSpawnSync)).toThrow(eaccesError);
  });

  it("spawnSync returning a non-zero exit -> 'denied'", () => {
    const deniedSpawnSync = (() =>
      ({
        exitCode: 1,
        stderr: Buffer.from('bwrap: setting up uid map: Permission denied\n'),
      }) as unknown as ReturnType<typeof Bun.spawnSync>) as unknown as typeof Bun.spawnSync;
    expect(probeUserNamespaceCapability(deniedSpawnSync)).toBe('denied');
  });

  it("spawnSync returning exit 0 -> 'ok'", () => {
    const okSpawnSync = (() =>
      ({ exitCode: 0, stderr: Buffer.from('') }) as unknown as ReturnType<typeof Bun.spawnSync>) as unknown as typeof Bun.spawnSync;
    expect(probeUserNamespaceCapability(okSpawnSync)).toBe('ok');
  });
});

/**
 * Builds a PATH farm (a temp directory symlinking every real PATH entry's
 * binaries, EXCLUDING any literally named `bwrap`) so a subprocess given
 * this PATH genuinely cannot resolve `bwrap`, without assuming this host
 * lacks it (it does not -- `which bwrap` resolves on this host, per the
 * production file's own module-header measurement). Mirrors
 * `probe-sdk-sandbox-settings-interaction.ts`'s own `buildPathWithoutBwrap`
 * (not exported there).
 *
 * A naive single-directory PATH filter (removing just the directory
 * `Bun.which('bwrap')` resolved into) is NOT enough on this host: `/bin` is
 * a symlink to `/usr/bin` (the Debian/Ubuntu merged-/usr layout), so
 * `bwrap` is independently resolvable through a SECOND PATH entry even
 * after the first is removed -- measured directly while building this
 * test. The farm approach sidesteps this because it filters by binary
 * NAME, not by directory identity.
 */
function buildPathWithoutBwrap(): string {
  const farm = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-2362-no-bwrap-'));
  const dirs = [...new Set((process.env.PATH ?? '').split(path.delimiter).filter(Boolean))];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === 'bwrap') continue;
      const dest = path.join(farm, name);
      if (fs.existsSync(dest)) continue;
      try {
        fs.symlinkSync(path.join(dir, name), dest);
      } catch {
        /* ignore individual symlink failures (dangling source, perms) */
      }
    }
  }
  return farm;
}

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const SMOKE_PATH = 'scripts/smoke/check-asrt-docker-socket-and-git-protection.ts';
const SPAWN_TIMEOUT_MS = 30_000;

/**
 * Real-subprocess, end-to-end test for the 'absent' branch (Issue #2362):
 * spawns the ACTUAL smoke script (never imports it -- `import-safety.test.ts`'s
 * own discipline) with a PATH engineered to make `bwrap` genuinely
 * unresolvable, and asserts the real process exit code and stdout. This is
 * the layer the pure-function tests above cannot cover: they prove the
 * DECISION is correct given an outcome, this proves the SMOKE AS A WHOLE
 * reaches that outcome and exits accordingly, which is what
 * `verify-multiuser-docker.sh --smokes` actually observes.
 *
 * Side-effect free: the precheck `process.exit(0)`s before `main()` creates
 * any fixture, spawns `srt`, or touches `AGENT_CONSOLE_HOME` -- this test
 * never reaches the elevation/billable path and needs no target user.
 *
 * POLARITY (measured manually while fixing Issue #2362, reverted
 * immediately after): with `probeUserNamespaceCapability`'s catch branch
 * reverted to its pre-fix `bail(...)` call, this exact farm-PATH invocation
 * exits 2 with `SMOKE FAILED (uncaught): Error: bwrap is not resolvable on
 * PATH ...` on stderr -- reproducing the Issue's own report verbatim.
 * After the fix it exits 0 with the bwrap-absent SKIP line on stdout.
 */
describe('check-asrt-docker-socket-and-git-protection smoke: bwrap-absent branch (real subprocess, Issue #2362)', () => {
  it(
    'bwrap unresolvable on PATH -> precheck exits 0 with the bwrap-absent SKIP line, never the harness-failure exit 2',
    () => {
      const farm = buildPathWithoutBwrap();
      try {
        // Sanity-check the farm itself before trusting the real invocation
        // below: it must genuinely fail to resolve `bwrap`, or this test
        // would silently exercise the OTHER (namespace-denied) branch
        // instead of the one it claims to cover. No equivalent check for
        // `bun` is needed (CodeRabbit finding, PR #2363): the spawn below
        // launches via `process.execPath` (an absolute path), never by
        // bare name, so `bun` being resolvable through this farm's PATH is
        // not a precondition this test depends on.
        expect(Bun.which('bwrap', { PATH: farm })).toBeNull();

        const result = Bun.spawnSync([process.execPath, SMOKE_PATH], {
          cwd: REPO_ROOT,
          env: { ...process.env, PATH: farm },
          timeout: SPAWN_TIMEOUT_MS,
        });
        const stdout = result.stdout.toString();
        const stderr = result.stderr.toString();
        const diagnostic = `exit=${result.exitCode}\nstdout:\n${stdout}\n\nstderr:\n${stderr}`;

        expect(result.exitCode, diagnostic).toBe(0);
        expect(stdout, diagnostic).toContain(USER_NAMESPACE_SKIP_MESSAGE_BWRAP_ABSENT);
        expect(stdout, diagnostic).not.toContain(USER_NAMESPACE_SKIP_MESSAGE);
        expect(stderr, diagnostic).not.toContain('SMOKE FAILED');
      } finally {
        fs.rmSync(farm, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS + 10_000,
  );
});
