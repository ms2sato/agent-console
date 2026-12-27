import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { bashTool, runBash, formatBashResult } from '../bash.js';
import { buildBashEnv } from '../env-cleaner.js';
import * as sandboxSrtWrap from '../../sandbox-srt-wrap.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

// Issue #2370: `ctx.bashRules === undefined` now REFUSES the call (the
// server's policy resolution was `'unresolved'`). Tests in this file that
// are not about the Bash permission gate itself supply this resolved-but-
// empty rules object so they exercise what they actually test, matching
// the "genuinely absent settings" shape -- never the gate's own
// `undefined` trigger, which has its own dedicated test below.
const NO_BASH_RULES = { deny: [], ask: [], allow: [] };

describe('bashTool', () => {
  let locationPath: string;

  beforeEach(async () => {
    locationPath = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'embedded-agent-bash-'));
  });

  afterEach(async () => {
    await fsPromises.rm(locationPath, { recursive: true, force: true });
  });

  it('executes a command and returns stdout', async () => {
    const result = await bashTool.execute({ command: 'echo hello' }, { locationPath, bashRules: NO_BASH_RULES });

    expect(result.ok).toBe(true);
    expect(result.result).toContain('hello');
  });

  it('starts a spawn override in its own working directory, not the session directory', async () => {
    const result = await runBash('ignored', {
      cwd: locationPath,
      timeoutMs: 5000,
      env: { PATH: process.env.PATH ?? '' },
      spawnOverride: { bin: 'sh', args: ['-c', 'pwd -P'], cwd: '/' },
    });

    expect(result.stdout).toBe('/\n');
  });

  it('rejects a missing command argument', async () => {
    const result = await bashTool.execute({}, { locationPath });

    expect(result.ok).toBe(false);
    expect(result.result).toBe('command is required and must be a string');
  });

  it('treats a non-zero exit code as a normal (non-failing) result', async () => {
    const result = await bashTool.execute({ command: 'exit 3' }, { locationPath, bashRules: NO_BASH_RULES });

    expect(result.ok).toBe(true);
    expect(result.result).toContain('Exit code: 3');
  });

  it('resolves with timedOut=true / ok=false instead of throwing when the command exceeds the timeout', async () => {
    const result = await runBash('sleep 0.5', {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 200,
    });

    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('kills the entire process group on timeout, including a backgrounded grandchild that escaped via &', async () => {
    const pidFile = path.join(locationPath, 'bg.pid');
    const start = Date.now();

    const result = await runBash(
      `sh -c 'nohup sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}'; sleep 5`,
      { cwd: locationPath, env: buildBashEnv(), timeoutMs: 500 },
    );
    const elapsedMs = Date.now() - start;

    expect(result.timedOut).toBe(true);
    // Well before the inner `sleep 5` would have completed on its own — proves
    // the process group was actually killed, not just that the outer await
    // eventually returned.
    expect(elapsedMs).toBeLessThan(3000);

    // Brief grace window for signal delivery to actually land.
    await new Promise((r) => setTimeout(r, 300));

    const pid = parseInt((await fsPromises.readFile(pidFile, 'utf-8')).trim(), 10);
    // Guard against a NaN pid (e.g. an empty pidFile read on a timing fluke)
    // silently turning into a false-positive pass: process.kill(NaN, 0) throws
    // a TypeError, which the catch block below would otherwise mistake for
    // "process not alive".
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it('truncates stdout to 16 KiB', async () => {
    const result = await runBash("head -c 20000 /dev/zero | tr '\\0' 'x'", {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 5000,
    });

    expect(result.stdout.length).toBe(16384);
  });

  it('bounds accumulation across many small chunks arriving over time, not just one large burst', async () => {
    // `head -c 20000` above can arrive as a single 'data' event (well under the
    // OS pipe buffer size), so it never exercises the per-chunk
    // `stdoutBytes < OUTPUT_MAX_BYTES` guard flipping from true to false on a
    // later chunk. This command emits 20 separate 2000-byte writes with a
    // sleep between each, forcing 20 distinct 'data' events (~40 KiB total,
    // well over the 16 KiB cap) spread across roughly a second. Note:
    // `truncateToBytes` at settle() always produces the correct final 16 KiB
    // result regardless of how much `stdout` grew internally, so this
    // assertion alone cannot distinguish "bounded per-chunk accumulation"
    // from "unbounded accumulation then truncated" purely from the outside --
    // it exercises the guard's skip branch across multiple events, while the
    // actual memory-growth bound is a property of the implementation.
    const result = await runBash(
      "for i in $(seq 1 20); do head -c 2000 /dev/zero | tr '\\0' 'x'; sleep 0.05; done",
      { cwd: locationPath, env: buildBashEnv(), timeoutMs: 5000 },
    );

    expect(result.stdout.length).toBe(16384);
  });

  it('does not append "[Exit code: null]" when the process is killed by a signal instead of timing out', async () => {
    const result = await bashTool.execute({ command: 'kill -9 $$' }, { locationPath, bashRules: NO_BASH_RULES });

    expect(result.result).not.toContain('Exit code: null');
    // Strengthened per the architect follow-up (Issue #1052): external
    // signal-death now surfaces an explicit marker instead of silence.
    expect(result.result).toContain('[Killed by signal]');
  });

  it('kills the process group and resolves {ok:false, aborted:true} when the caller aborts mid-execution', async () => {
    const pidFile = path.join(locationPath, 'abort.pid');
    const controller = new AbortController();

    const runPromise = runBash(`echo $$ > ${pidFile}; sleep 300`, {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 600_000,
      signal: controller.signal,
    });

    // Wait for the pid file to appear so we know the process actually started
    // before aborting (otherwise we could abort before spawn() has a pid).
    let pid: number | undefined;
    for (let i = 0; i < 50; i++) {
      try {
        const parsed = parseInt((await fsPromises.readFile(pidFile, 'utf-8')).trim(), 10);
        // A read that races the writer's open()-before-write can observe an
        // empty file (NaN here) rather than ENOENT -- retry instead of
        // accepting a NaN pid, which would otherwise make process.kill(pid, 0)
        // below throw and silently pass as "process not alive".
        if (Number.isNaN(parsed)) {
          throw new Error('pid file read before it was written');
        }
        pid = parsed;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(pid).toBeGreaterThan(0);

    const start = Date.now();
    controller.abort();
    const result = await runPromise;
    const elapsedMs = Date.now() - start;

    expect(result).toMatchObject({ ok: false, aborted: true, timedOut: false });
    // Worst case: 2s grace + escalation, well under the 300s sleep.
    expect(elapsedMs).toBeLessThan(2500);

    let alive = true;
    try {
      process.kill(pid as number, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it('kills the process and resolves correctly when the signal is already aborted before runBash is called', async () => {
    const controller = new AbortController();
    controller.abort();

    const start = Date.now();
    const result = await runBash('sleep 300', {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 600_000,
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - start;

    expect(result.aborted).toBe(true);
    expect(result.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(2500);
  });

  it('reassembles a multi-byte UTF-8 character whose bytes arrive in separate data events', async () => {
    // 'é' encodes to 2 bytes in UTF-8 (0xC3 0xA9 = octal \303 \251). Two
    // separate `printf` invocations with a `sleep` between them force two
    // distinct 'data' events (mirroring the "bounds accumulation" test's
    // technique above), defeating OS pipe coalescing and exercising the
    // StringDecoder boundary-carry logic. POSIX printf's `\xHH` escape is not
    // portable across `sh` implementations, so octal `\NNN` is used instead.
    const result = await runBash("printf '\\303'; sleep 0.05; printf '\\251'", {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 5000,
    });

    expect(result.stdout).toBe('é');
    expect(result.stdout).not.toContain('�');
  });

  it('forwards the identity AGENT_CONSOLE_* keys and strips every other AGENT_CONSOLE_* key (and its value) from the spawned command', async () => {
    // Issue #1694 (C4): buildBashEnv is an allowlist now. Seed one identity
    // key and one non-identity key on the loop's own env and read the child's
    // `env` back: the identity key must reach the child with this value, the
    // non-identity key must not (nor its value). Reach measured: reverting
    // env-cleaner.ts to the pre-#1694 blanket strip fails the SESSION_ID
    // positive; dropping the strip fails the MCP_TOKEN negative.
    const previousToken = process.env.AGENT_CONSOLE_MCP_TOKEN;
    const previousSession = process.env.AGENT_CONSOLE_SESSION_ID;
    process.env.AGENT_CONSOLE_MCP_TOKEN = 'secret-token-xyz';
    process.env.AGENT_CONSOLE_SESSION_ID = 'sess-from-bash-test';
    try {
      const result = await bashTool.execute({ command: 'env' }, { locationPath, bashRules: NO_BASH_RULES });

      expect(result.result).not.toContain('secret-token-xyz');
      // Line-anchored key checks, NOT a plain substring check on the whole
      // blob: this test can itself run inside a delegated/elevated
      // agent-console session whose ambient SUDO_COMMAND env var legitimately
      // contains the literal text "AGENT_CONSOLE_" (from the elevation
      // invocation's own `export AGENT_CONSOLE_SESSION_ID=...` command line)
      // without that being a leak of buildBashEnv's key-based filtering. The
      // same ambient session also makes the OTHER identity keys
      // (WORKER_ID / BASE_URL / PARENT_*) legitimately present in this
      // process's env, so the negative is scoped to the seeded non-identity
      // key rather than "no AGENT_CONSOLE_ line at all".
      expect(result.result).toMatch(/(^|\n)AGENT_CONSOLE_SESSION_ID=sess-from-bash-test($|\n)/);
      expect(result.result).not.toMatch(/(^|\n)AGENT_CONSOLE_MCP_TOKEN=/);
      expect(result.result).toContain('PATH=');
    } finally {
      if (previousToken === undefined) {
        delete process.env.AGENT_CONSOLE_MCP_TOKEN;
      } else {
        process.env.AGENT_CONSOLE_MCP_TOKEN = previousToken;
      }
      if (previousSession === undefined) {
        delete process.env.AGENT_CONSOLE_SESSION_ID;
      } else {
        process.env.AGENT_CONSOLE_SESSION_ID = previousSession;
      }
    }
  });

  it('formats an aborted result with the abort marker, independent of exit code', () => {
    const output = formatBashResult(
      { ok: false, exitCode: null, stdout: 'partial output', stderr: '', timedOut: false, aborted: true },
      5000,
    );

    expect(output).toContain('partial output');
    expect(output).toContain('[Command aborted and its process group was terminated.]');
    // aborted takes priority over the exitCode===null branch in the else-if chain.
    expect(output).not.toContain('[Killed by signal]');
  });

  it('formats stderr output alongside the exit-code / signal-kill marker', () => {
    const withExitCode = formatBashResult(
      { ok: true, exitCode: 3, stdout: '', stderr: 'boom', timedOut: false, aborted: false },
      5000,
    );
    expect(withExitCode).toContain('[stderr]\nboom');
    expect(withExitCode).toContain('[Exit code: 3]');

    const withoutExitCode = formatBashResult(
      { ok: false, exitCode: null, stdout: '', stderr: 'boom', timedOut: false, aborted: false },
      5000,
    );
    expect(withoutExitCode).toContain('[stderr]\nboom');
    expect(withoutExitCode).toContain('[Killed by signal]');
  });

  it('escalates to SIGKILL after the grace period when the process ignores SIGTERM', async () => {
    const pidFile = path.join(locationPath, 'ignore-term.pid');
    const start = Date.now();

    const result = await runBash(`trap '' TERM; echo $$ > ${pidFile}; while :; do :; done`, {
      cwd: locationPath,
      env: buildBashEnv(),
      timeoutMs: 500,
    });
    const elapsedMs = Date.now() - start;

    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    // The process ignores SIGTERM (trap '' TERM), so it can only have died via
    // the SIGKILL escalation fired KILL_GRACE_MS after the SIGTERM -- proves
    // the escalation branch actually ran, not just that SIGTERM alone worked.
    // Bounds are widened (vs. the raw ~2500ms expectation) to tolerate CI
    // scheduling jitter around the real setTimeout-driven grace window.
    expect(elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(elapsedMs).toBeLessThan(6000);

    // Brief grace window for signal delivery to actually land.
    await new Promise((r) => setTimeout(r, 300));

    const pid = parseInt((await fsPromises.readFile(pidFile, 'utf-8')).trim(), 10);
    // Guard against a NaN pid (e.g. an empty pidFile read on a timing fluke)
    // silently turning into a false-positive pass: process.kill(NaN, 0) throws
    // a TypeError, which the catch block below would otherwise mistake for
    // "process not alive".
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it('surfaces a spawn failure (e.g. ENOENT from a nonexistent cwd) as {ok:false} instead of throwing', async () => {
    // Exercises the real `child.on('error', ...)` path via an actual spawn
    // failure (nonexistent cwd) rather than mocking `spawn`, per this repo's
    // "mock at the lowest level" testing rule -- a real OS-level failure is
    // lower-level than mocking the child_process module.
    const result = await runBash('echo hi', {
      cwd: path.join(locationPath, 'this-directory-does-not-exist'),
      env: buildBashEnv(),
      timeoutMs: 5000,
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.stderr).toContain('Failed to spawn command');
  });

  it('rejects non-string/non-number typed timeout and description arguments', async () => {
    const badTimeout = await bashTool.execute({ command: 'echo hi', timeout: 'not-a-number' }, { locationPath });
    expect(badTimeout.ok).toBe(false);
    expect(badTimeout.result).toBe('timeout must be a number');

    const badDescription = await bashTool.execute({ command: 'echo hi', description: 42 }, { locationPath });
    expect(badDescription.ok).toBe(false);
    expect(badDescription.result).toBe('description must be a string');
  });

  /**
   * Hoisted to `describe('bashTool', ...)` scope (rather than nested inside
   * only the "OS-level sandbox wrap" describe below) so the sibling "Bash
   * permission rules" describe (Layer 2 PR F3a, #2371) can reuse the same
   * fixtures for its own sandboxed-branch cases.
   */
  function emptySandboxConfig(): EmbeddedAgentSandboxConfig {
    return {
      enabled: true,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: [], allow: [], ask: [] },
    };
  }

  const sandboxContext = { homeDir: '/home/fixture-user', gitCommonDir: null, gitDir: null, gitRedirectFile: null };

  /**
   * A stub "srt" CLI: a real, executable bun script (spawned via the real
   * `process.execPath`), standing in for the real `srt` binary this test
   * never needs to install. Reports its own argv (everything after the
   * script path) and whether the `--settings` file existed AT THE TIME
   * this stub ran, then exits with `exitCode`. Mirrors "mock at the lowest
   * level" (testing.md): this is a real OS-level spawn, not a mocked
   * `child_process`.
   */
  async function writeStubSrtCli(dir: string, exitCode = 0): Promise<string> {
    const stubPath = path.join(dir, 'stub-srt-cli.js');
    await fsPromises.writeFile(
      stubPath,
      [
        "const fs = require('node:fs');",
        "const idx = process.argv.indexOf('--settings');",
        'const configPath = process.argv[idx + 1];',
        'const configExists = fs.existsSync(configPath);',
        'console.log(JSON.stringify({ argv: process.argv.slice(2), configExists }));',
        `process.exit(${exitCode});`,
      ].join('\n'),
    );
    return stubPath;
  }

  describe('OS-level sandbox wrap (Layer 2 PR E, #2365)', () => {
    it("ctx.sandboxWrap undefined: byte-identical behavior to before this PR (regression)", async () => {
      const result = await bashTool.execute({ command: 'echo hello' }, { locationPath, bashRules: NO_BASH_RULES });
      expect(result.ok).toBe(true);
      expect(result.result).toContain('hello');
    });

    it("ctx.sandboxWrap = {status:'unavailable'}: refuses the call with no process spawned, and the message never says \"permission\"", async () => {
      // A nonexistent cwd: if `runBash` had actually been reached, it would
      // return {ok:false} with a DIFFERENT message ("Failed to spawn
      // command: ..."). The exact fixed refusal text below -- not that
      // text -- is the evidence the spawn path was never reached.
      const result = await bashTool.execute(
        { command: 'echo hello' },
        {
          locationPath: path.join(locationPath, 'this-directory-does-not-exist'),
          sandboxWrap: { status: 'unavailable' },
          bashRules: NO_BASH_RULES,
        },
      );
      expect(result.ok).toBe(false);
      expect(result.result).not.toContain('Failed to spawn command');
      expect(result.result.toLowerCase()).not.toContain('permission');
      expect(result.result.toLowerCase()).toContain('sandbox');
    });

    it("ctx.sandboxWrap = {status:'enabled'}: spawns through the srt argv shape (--settings <file> -c <command>), the config file exists when the stub reads it, and is removed after a successful run", async () => {
      const stubCliPath = await writeStubSrtCli(locationPath, 0);
      const wrap = {
        status: 'enabled' as const,
        asrtBunPath: process.execPath,
        asrtCliPath: stubCliPath,
        config: emptySandboxConfig(),
        context: sandboxContext,
      };

      const result = await bashTool.execute({ command: 'echo hello' }, { locationPath, sandboxWrap: wrap, bashRules: NO_BASH_RULES });
      expect(result.ok).toBe(true);
      const parsed = JSON.parse(result.result.trim());
      expect(parsed.argv.slice(0, 1)).toEqual(['--settings']);
      expect(parsed.argv[2]).toBe('-c');
      expect(parsed.argv[3]).toBe('echo hello');
      expect(parsed.configExists).toBe(true);

      const configPath = parsed.argv[1] as string;
      await expect(fsPromises.access(configPath)).rejects.toThrow();
    });

    it("ctx.sandboxWrap = {status:'enabled'}: the config file is removed even when the wrapped command itself exits non-zero (cleanup runs regardless of outcome)", async () => {
      const stubCliPath = await writeStubSrtCli(locationPath, 7);
      const wrap = {
        status: 'enabled' as const,
        asrtBunPath: process.execPath,
        asrtCliPath: stubCliPath,
        config: emptySandboxConfig(),
        context: sandboxContext,
      };

      const result = await bashTool.execute({ command: 'echo hello' }, { locationPath, sandboxWrap: wrap, bashRules: NO_BASH_RULES });
      expect(result.result).toContain('[Exit code: 7]');
      const parsed = JSON.parse(result.result.split('\n')[0]);
      const configPath = parsed.argv[1] as string;
      await expect(fsPromises.access(configPath)).rejects.toThrow();
    });

    // Major 1 (TOCTOU hardening on the scratch directory `prepareSrtInvocation`
    // writes into): a `SandboxScratchDirIntegrityError` must be caught HERE
    // and turned into the same per-call-only refusal as `{status:
    // 'unavailable'}`, never propagate up to `main.ts`'s activation code.
    //
    // CodeRabbit (3rd review round): this test used to rename/chmod the
    // REAL, FIXED, uid-based scratch directory `resolveSrtConfigScratchDir()`
    // resolves -- the SAME path a real, concurrently-running embedded-agent
    // worker on this host/uid would be using for its own in-flight `Bash`
    // calls. Whether the real integrity check actually DETECTS a bad
    // scratch directory is `sandbox-srt-wrap.test.ts`'s job (exercised
    // there against an isolated test-owned path, never the shared
    // production one); this test's only job is `execute()`'s OWN catch
    // wiring, so it spies on `prepareSrtInvocation` itself (single-install,
    // restored in `finally`, same discipline testing.md's spyOn section
    // requires) to reject with the same error class -- no real filesystem
    // condition, no shared path, no process ever spawned.
    it("ctx.sandboxWrap = {status:'enabled'}: a scratch-directory integrity failure refuses this one call (no process spawned) rather than throwing out of execute()", async () => {
      const prepareSpy = spyOn(sandboxSrtWrap, 'prepareSrtInvocation').mockRejectedValue(
        new sandboxSrtWrap.SandboxScratchDirIntegrityError('simulated scratch-directory integrity failure'),
      );
      try {
        const stubCliPath = await writeStubSrtCli(locationPath, 0);
        const wrap = {
          status: 'enabled' as const,
          asrtBunPath: process.execPath,
          asrtCliPath: stubCliPath,
          config: emptySandboxConfig(),
          context: sandboxContext,
        };

        const result = await bashTool.execute(
          { command: 'echo hello' },
          { locationPath, sandboxWrap: wrap, bashRules: NO_BASH_RULES },
        );
        expect(result.ok).toBe(false);
        expect(result.result.toLowerCase()).toContain('sandbox');
        expect(result.result.toLowerCase()).toContain('integrity');
      } finally {
        prepareSpy.mockRestore();
      }
    });
  });

  describe('Bash permission rules (Layer 2 PR F3a, #2371)', () => {
    /** A stub "srt" CLI that, if ever spawned, touches a sentinel file -- used to prove it was NEVER invoked when a command is blocked by a permission rule. */
    async function writeSpawnSentinelSrtCli(dir: string, sentinelFile: string): Promise<string> {
      const stubPath = path.join(dir, 'spawn-sentinel-srt-cli.js');
      await fsPromises.writeFile(
        stubPath,
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(sentinelFile)}, 'SRT_WAS_SPAWNED');`,
          'process.exit(0);',
        ].join('\n'),
      );
      return stubPath;
    }

    async function expectNoProcessSpawned(markerFile: string): Promise<void> {
      await expect(fsPromises.access(markerFile)).rejects.toThrow();
    }

    // --- Non-sandboxed branch (ctx.sandboxWrap undefined) ---

    it('a deny rule matching the command blocks it and spawns nothing (non-sandboxed)', async () => {
      const markerFile = path.join(locationPath, 'deny-marker.txt');
      const result = await bashTool.execute(
        { command: `touch ${markerFile}` },
        { locationPath, bashRules: { deny: ['touch *'], ask: [], allow: [] } },
      );

      expect(result.ok).toBe(false);
      expect(result.result).toContain('Blocked by this agent\'s Bash permission rule');
      expect(result.result).toContain('"touch *"');
      expect(result.result).toContain('(deny)');
      await expectNoProcessSpawned(markerFile);
    });

    it('an ask rule matching the command blocks it identically to deny, and spawns nothing (non-sandboxed)', async () => {
      const markerFile = path.join(locationPath, 'ask-marker.txt');
      const result = await bashTool.execute(
        { command: `touch ${markerFile}` },
        { locationPath, bashRules: { deny: [], ask: ['touch *'], allow: [] } },
      );

      expect(result.ok).toBe(false);
      expect(result.result).toContain('Blocked by this agent\'s Bash permission rule');
      expect(result.result).toContain('(ask)');
      await expectNoProcessSpawned(markerFile);
    });

    it('a non-matching command runs normally -- positive control (non-sandboxed)', async () => {
      const markerFile = path.join(locationPath, 'control-marker.txt');
      const result = await bashTool.execute(
        { command: `touch ${markerFile}` },
        { locationPath, bashRules: { deny: ['rm *'], ask: [], allow: [] } },
      );

      expect(result.ok).toBe(true);
      // `fsPromises.access` resolving (not rejecting) proves the marker file
      // exists; its RESOLVED VALUE is not asserted because the memfs mock
      // resolves `null` where real `fs.promises.access` resolves `undefined`
      // -- a mock-vs-real quirk unrelated to the permission check under test.
      await fsPromises.access(markerFile);
    });

    // Issue #2370: `ctx.bashRules === undefined` means the server's policy
    // resolution was `'unresolved'` (the resolver threw), never "no
    // settings exist" -- so this now REFUSES rather than degrading to
    // empty rules. Polarity: fails (allows the command) if the `#2370`
    // refusal check in `bash.ts` is reverted.
    it('ctx.bashRules absent -- refuses the call rather than degrading to empty rules (non-sandboxed)', async () => {
      const markerFile = path.join(locationPath, 'unresolved-marker.txt');
      const result = await bashTool.execute({ command: `touch ${markerFile}` }, { locationPath });
      expect(result.ok).toBe(false);
      expect(result.result).toContain('Bash permission policy could not be resolved');
      await expectNoProcessSpawned(markerFile);
    });

    it('ctx.bashRules absent -- answers with ctx.sandboxRefusalText when the server sent one', async () => {
      const markerFile = path.join(locationPath, 'refusal-text-marker.txt');
      const result = await bashTool.execute(
        { command: `touch ${markerFile}` },
        { locationPath, sandboxRefusalText: 'Refused: /w/.claude/settings.json cannot be applied (x: y). Fix: z.' },
      );
      expect(result).toEqual({ ok: false, result: 'Refused: /w/.claude/settings.json cannot be applied (x: y). Fix: z.' });
      await expectNoProcessSpawned(markerFile);
    });

    // --- Sandboxed branch (ctx.sandboxWrap.status === 'enabled') ---
    // The permission check runs BEFORE the sandbox-wrap branches, so a
    // blocked command must never reach `prepareSrtInvocation` / spawn the
    // (stub) `srt` CLI at all -- proven via a sentinel the stub would write
    // if it were ever invoked.

    it('a deny rule matching the command blocks it and spawns nothing, including no srt invocation (sandboxed)', async () => {
      const sentinelFile = path.join(locationPath, 'srt-spawn-sentinel-deny.txt');
      const stubCliPath = await writeSpawnSentinelSrtCli(locationPath, sentinelFile);
      const wrap = {
        status: 'enabled' as const,
        asrtBunPath: process.execPath,
        asrtCliPath: stubCliPath,
        config: emptySandboxConfig(),
        context: sandboxContext,
      };

      const result = await bashTool.execute(
        { command: 'echo should-never-run' },
        { locationPath, sandboxWrap: wrap, bashRules: { deny: ['echo *'], ask: [], allow: [] } },
      );

      expect(result.ok).toBe(false);
      expect(result.result).toContain('Blocked by this agent\'s Bash permission rule');
      await expectNoProcessSpawned(sentinelFile);
    });

    it('an ask rule matching the command blocks it identically to deny, and spawns nothing including no srt invocation (sandboxed)', async () => {
      const sentinelFile = path.join(locationPath, 'srt-spawn-sentinel-ask.txt');
      const stubCliPath = await writeSpawnSentinelSrtCli(locationPath, sentinelFile);
      const wrap = {
        status: 'enabled' as const,
        asrtBunPath: process.execPath,
        asrtCliPath: stubCliPath,
        config: emptySandboxConfig(),
        context: sandboxContext,
      };

      const result = await bashTool.execute(
        { command: 'echo should-never-run' },
        { locationPath, sandboxWrap: wrap, bashRules: { deny: [], ask: ['echo *'], allow: [] } },
      );

      expect(result.ok).toBe(false);
      expect(result.result).toContain('Blocked by this agent\'s Bash permission rule');
      await expectNoProcessSpawned(sentinelFile);
    });

    it('a non-matching command runs normally through the real srt wrap -- positive control (sandboxed)', async () => {
      const stubCliPath = await writeStubSrtCli(locationPath, 0);
      const wrap = {
        status: 'enabled' as const,
        asrtBunPath: process.execPath,
        asrtCliPath: stubCliPath,
        config: emptySandboxConfig(),
        context: sandboxContext,
      };

      const result = await bashTool.execute(
        { command: 'echo hello' },
        { locationPath, sandboxWrap: wrap, bashRules: { deny: ['rm *'], ask: [], allow: [] } },
      );

      expect(result.ok).toBe(true);
      const parsed = JSON.parse(result.result.trim());
      expect(parsed.argv[3]).toBe('echo hello');
    });
  });
});
