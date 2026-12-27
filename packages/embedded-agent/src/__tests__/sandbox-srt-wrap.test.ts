import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { mkdtemp, realpath, rm, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';
import {
  resolveSrtBinaryPaths,
  buildSrtSandboxWrapContext,
  prepareSrtInvocation,
  resolveSrtConfigScratchDir,
  ensureScratchDirIntegrity,
  SandboxScratchDirIntegrityError,
  type BashSandboxWrapContext,
} from '../sandbox-srt-wrap.js';
import { bashTool } from '../tools/bash.js';
import { SandboxGitResolutionError } from '../sandbox-context-resolver.js';
import { SANDBOX_SHIM_SOURCE, SANDBOX_SHIM_START, SESSION_BUN_FLAGS, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

// Captured at module top (testing.md's single-install spyOn discipline): a
// later spy must call the ORIGINAL implementation, never the currently
// (possibly already spied) property value.
const REAL_LSTAT = fs.lstat;

const dirs: string[] = [];

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SESSION_DIR = '/srv/fixture-session';

const settingsPath = (spawnOverride: { args: string[] }): string =>
  spawnOverride.args[spawnOverride.args.indexOf('--settings') + 1]!;

function emptyConfig(overrides: Partial<EmbeddedAgentSandboxConfig> = {}): EmbeddedAgentSandboxConfig {
  return {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
    ...overrides,
  };
}

async function makeExecutableFile(dir: string, name: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, '#!/bin/sh\nexit 0\n');
  await chmod(filePath, 0o755);
  return filePath;
}

describe('resolveSrtBinaryPaths', () => {
  it('resolves both paths when present, absolute and executable', async () => {
    const dir = await mkTmp('srt-wrap-bin-');
    const bunPath = await makeExecutableFile(dir, 'bun');
    const cliPath = await makeExecutableFile(dir, 'cli.js');

    const result = await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: cliPath });
    expect(result).toEqual({ asrtBunPath: bunPath, asrtCliPath: cliPath });
  });

  it('returns null when either var is missing', async () => {
    const dir = await mkTmp('srt-wrap-bin-missing-');
    const bunPath = await makeExecutableFile(dir, 'bun');

    expect(await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath })).toBeNull();
    expect(await resolveSrtBinaryPaths({})).toBeNull();
  });

  it('returns null when either path is empty after trim', async () => {
    const dir = await mkTmp('srt-wrap-bin-empty-');
    const bunPath = await makeExecutableFile(dir, 'bun');
    expect(await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: '   ' })).toBeNull();
  });

  it('returns null when either path is relative', async () => {
    const dir = await mkTmp('srt-wrap-bin-relative-');
    const bunPath = await makeExecutableFile(dir, 'bun');
    expect(await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: 'cli.js' })).toBeNull();
  });

  it('returns null when either path does not exist', async () => {
    const dir = await mkTmp('srt-wrap-bin-notexist-');
    const bunPath = await makeExecutableFile(dir, 'bun');
    const missing = join(dir, 'does-not-exist');
    expect(await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: missing })).toBeNull();
  });

  it('returns null when a path exists but is not executable', async () => {
    const dir = await mkTmp('srt-wrap-bin-notexec-');
    const bunPath = await makeExecutableFile(dir, 'bun');
    const nonExecPath = join(dir, 'cli.js');
    await writeFile(nonExecPath, '// not executable');
    await chmod(nonExecPath, 0o644);
    expect(await resolveSrtBinaryPaths({ ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: nonExecPath })).toBeNull();
  });
});

describe('buildSrtSandboxWrapContext', () => {
  it('returns undefined when config is null, and never resolves binaries or git context', async () => {
    const result = await buildSrtSandboxWrapContext(null, '/does/not/matter', {
      env: { ASRT_BUN_PATH: '/should/not/be/read', ASRT_CLI_PATH: '/should/not/be/read' },
    });
    expect(result).toBeUndefined();
  });

  // Layer 2 PR F3a (#2371): a non-null config with `enabled: false` (the
  // server now sends this shape instead of collapsing it to `null`) must
  // still return `undefined`, never resolving binaries or git context --
  // same contract as the `config === null` case above. Polarity: removing
  // the `|| !config.enabled` check from `buildSrtSandboxWrapContext` makes
  // this test fail (it would instead resolve binaries/context and return
  // `{status: 'unavailable'}` or `{status: 'enabled', ...}`).
  it('returns undefined when config is non-null but enabled is false, and never resolves binaries or git context', async () => {
    const result = await buildSrtSandboxWrapContext(emptyConfig({ enabled: false }), '/does/not/matter', {
      env: { ASRT_BUN_PATH: '/should/not/be/read', ASRT_CLI_PATH: '/should/not/be/read' },
    });
    expect(result).toBeUndefined();
  });

  it("returns {status: 'unavailable'} when the srt binaries cannot be resolved", async () => {
    const dir = await mkTmp('srt-wrap-ctx-unavailable-');
    const result = await buildSrtSandboxWrapContext(emptyConfig(), dir, {
      env: {},
      resolveSandboxContextDeps: { homeDirImpl: () => '/home/fixture-user' },
    });
    expect(result).toEqual({ status: 'unavailable' });
  });

  it("returns {status: 'enabled', ...} with the resolved context and binaries when both resolve", async () => {
    const binDir = await mkTmp('srt-wrap-ctx-bin-');
    const bunPath = await makeExecutableFile(binDir, 'bun');
    const cliPath = await makeExecutableFile(binDir, 'cli.js');
    const cwdDir = await mkTmp('srt-wrap-ctx-cwd-');
    const config = emptyConfig();

    const result = await buildSrtSandboxWrapContext(config, cwdDir, {
      env: { ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: cliPath },
      resolveSandboxContextDeps: { homeDirImpl: () => '/home/fixture-user' },
    });

    expect(result).toEqual({
      status: 'enabled',
      asrtBunPath: bunPath,
      asrtCliPath: cliPath,
      config,
      context: { homeDir: '/home/fixture-user', gitCommonDir: null, gitDir: null, gitRedirectFile: null },
    });
  });

  // Findings 1/2: a git-resolution failure (or a
  // missing `srt` binary) must NEVER propagate out of this function as a
  // rejection -- `main.ts`'s call site sits inside the SAME try block that
  // aborts the whole worker on an MCP-connect failure, so an uncaught
  // rejection here would abort worker activation entirely, not just fail
  // one `Bash` call closed.
  describe('never rejects (Findings 1/2)', () => {
    it('(a) binaries missing: returns {status: "unavailable"} and NEVER calls the git-resolution impl -- the binary check gates it, not a coincidence', async () => {
      const dir = await mkTmp('srt-wrap-ctx-gate-order-');
      let gitRevParseCalled = false;
      const result = await buildSrtSandboxWrapContext(emptyConfig(), dir, {
        env: {},
        resolveSandboxContextDeps: {
          homeDirImpl: () => '/home/fixture-user',
          gitRevParseImpl: async () => {
            gitRevParseCalled = true;
            throw new Error('git-resolution impl must never be called when binaries are missing');
          },
        },
      });
      expect(result).toEqual({ status: 'unavailable' });
      expect(gitRevParseCalled).toBe(false);
    });

    it('(b) binaries present, git resolution throws SandboxGitResolutionError: returns {status: "unavailable"}, not a rejection', async () => {
      const binDir = await mkTmp('srt-wrap-ctx-git-fail-bin-');
      const bunPath = await makeExecutableFile(binDir, 'bun');
      const cliPath = await makeExecutableFile(binDir, 'cli.js');
      const cwdDir = await mkTmp('srt-wrap-ctx-git-fail-cwd-');

      const resultPromise = buildSrtSandboxWrapContext(emptyConfig(), cwdDir, {
        env: { ASRT_BUN_PATH: bunPath, ASRT_CLI_PATH: cliPath },
        resolveSandboxContextDeps: {
          homeDirImpl: () => '/home/fixture-user',
          gitRevParseImpl: async () => {
            throw new SandboxGitResolutionError('git rev-parse failed (exit 128): simulated missing git binary');
          },
        },
      });

      // Never rejects -- this is the assertion itself, not merely a
      // precondition for the one below.
      await expect(resultPromise).resolves.toEqual({ status: 'unavailable' });
    });
  });
});

describe('prepareSrtInvocation', () => {
  function enabledWrap(overrides: Partial<Extract<BashSandboxWrapContext, { status: 'enabled' }>> = {}) {
    return {
      status: 'enabled' as const,
      asrtBunPath: '/usr/local/bin/bun',
      asrtCliPath: '/usr/local/lib/asrt/cli.js',
      config: emptyConfig(),
      context: { homeDir: '/home/fixture-user', gitCommonDir: null, gitDir: null, gitRedirectFile: null },
      ...overrides,
    };
  }

  it('builds the spawn override with the bun/cli paths and --settings/-c argv, writes the config file, and cleanup removes it', async () => {
    const wrap = enabledWrap();
    const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);

    expect(spawnOverride.bin).toBe(wrap.asrtBunPath);
    expect(spawnOverride.cwd).toBe('/');
    const configFilePath = settingsPath(spawnOverride);
    expect(spawnOverride.args).toEqual([
      ...SESSION_BUN_FLAGS,
      '-e',
      SANDBOX_SHIM_SOURCE,
      SANDBOX_SHIM_START,
      SESSION_DIR,
      wrap.asrtCliPath,
      '--settings',
      configFilePath,
      '-c',
      'echo hello',
    ]);
    // The config file is the only file the call writes.
    expect(await fs.readdir(join(configFilePath, '..'))).toEqual(['config.json']);

    // The config file exists and carries the built SandboxRuntimeConfig.
    const content = await fs.readFile(configFilePath, 'utf-8');
    const parsed = JSON.parse(content);
    expect(parsed.filesystem.disabled).toBe(false);
    expect(parsed.network.allowAllUnixSockets).toBe(false);

    await cleanup();
    await expect(fs.access(configFilePath)).rejects.toThrow();
  });

  it('cleanup is safe to call even if the file was already removed', async () => {
    const wrap = enabledWrap();
    const { cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);
    await cleanup();
    await expect(cleanup()).resolves.toBeUndefined();
  });

  it('each invocation writes to a uniquely-named file', async () => {
    const wrap = enabledWrap();
    const a = await prepareSrtInvocation(wrap, 'echo a', SESSION_DIR);
    const b = await prepareSrtInvocation(wrap, 'echo b', SESSION_DIR);
    expect(settingsPath(a.spawnOverride)).not.toBe(settingsPath(b.spawnOverride));
    await a.cleanup();
    await b.cleanup();
  });

  // Finding 3 (Overlay 4): the written config
  // unconditionally deny-writes the FIXED scratch directory, and cleanup
  // removes the whole per-call directory (not merely the file inside it).
  describe('sandbox-config scratch directory (Finding 3)', () => {
    // Minor 1 (CodeRabbit, second round): every case below used to assert
    // first and `cleanup()` LAST -- a failed assertion skipped cleanup and
    // leaked the per-call directory. Wrapped in try/finally so cleanup
    // always runs, same shape CodeRabbit's own suggested diff used.
    it("writes the config file inside a subdirectory of resolveSrtConfigScratchDir()'s fixed path", async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);
      try {
        const configFilePath = settingsPath(spawnOverride);
        expect(configFilePath.startsWith(`${resolveSrtConfigScratchDir()}/`)).toBe(true);
      } finally {
        await cleanup();
      }
    });

    it('the written config unconditionally denies writing the fixed scratch directory, even when the worker policy aggressively allows /tmp', async () => {
      const wrap = enabledWrap({
        config: emptyConfig({
          filesystem: { denyRead: [], allowRead: [], allowWrite: ['/tmp'], denyWrite: [] },
        }),
      });
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);
      try {
        const configFilePath = settingsPath(spawnOverride);
        const parsed = JSON.parse(await fs.readFile(configFilePath, 'utf-8'));
        expect(parsed.filesystem.allowWrite).toEqual(['/tmp']);
        expect(parsed.filesystem.denyWrite).toContain(resolveSrtConfigScratchDir());
      } finally {
        await cleanup();
      }
    });

    it("cleanup removes the WHOLE per-call directory, not merely the config file inside it", async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);
      try {
        const configFilePath = settingsPath(spawnOverride);
        const callDir = configFilePath.slice(0, configFilePath.lastIndexOf('/'));
        expect(callDir.startsWith(`${resolveSrtConfigScratchDir()}/`)).toBe(true);

        await cleanup();
        await expect(fs.access(configFilePath)).rejects.toThrow();
        await expect(fs.access(callDir)).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });

    it('the per-call directory is created mode 0700 (defense in depth for the cross-OS-user case)', async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR);
      try {
        const configFilePath = settingsPath(spawnOverride);
        const callDir = configFilePath.slice(0, configFilePath.lastIndexOf('/'));
        const stat = await fs.stat(callDir);
        expect(stat.mode & 0o777).toBe(0o700);
      } finally {
        await cleanup();
      }
    });
  });

  // Major 2: `prepareSrtInvocation` also deny-writes the GATEWAY's own
  // known scratch root when `SANDBOX_GATEWAY_SCRATCH_DIR` is
  // present in `deps.env` -- and omits it (degraded, not broken) when
  // absent, never throwing either way.
  describe('gateway scratch-root propagation via env (Major 2)', () => {
    const GATEWAY_SCRATCH_DIR = '/var/lib/agent-console/sandbox-configs';

    it('denies the gateway scratch root too when the env var is present', async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR, {
        env: { SANDBOX_GATEWAY_SCRATCH_DIR: GATEWAY_SCRATCH_DIR },
      });
      try {
        const configFilePath = settingsPath(spawnOverride);
        const parsed = JSON.parse(await fs.readFile(configFilePath, 'utf-8'));
        expect(parsed.filesystem.denyWrite).toContain(GATEWAY_SCRATCH_DIR);
        expect(parsed.filesystem.denyWrite).toContain(resolveSrtConfigScratchDir());
      } finally {
        await cleanup();
      }
    });

    it('omits the gateway scratch root (not an error) when the env var is absent', async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR, { env: {} });
      try {
        const configFilePath = settingsPath(spawnOverride);
        const parsed = JSON.parse(await fs.readFile(configFilePath, 'utf-8'));
        expect(parsed.filesystem.denyWrite).not.toContain(GATEWAY_SCRATCH_DIR);
        expect(parsed.filesystem.denyWrite).toEqual([resolveSrtConfigScratchDir()]);
      } finally {
        await cleanup();
      }
    });
  });

  // Major 1: TOCTOU hardening on resolveSrtConfigScratchDir()'s own FIXED
  // path. `fs.mkdir({recursive: true})` is a no-op on an existing path, so
  // these tests construct the pre-existing-attacker-controlled-path
  // condition directly on the real filesystem (not mocked) and confirm
  // `prepareSrtInvocation` refuses rather than proceeding. The FIXED path
  // is shared with every other test/smoke run by this same OS user on this
  // host, so each test backs up whatever currently occupies it, runs with a
  // deliberately-broken replacement, and restores the backup afterward --
  // the same "diff back to clean" discipline `testing.md`'s polarity
  // section uses for production-code round trips, applied here to a
  // shared filesystem path instead of a source file.
  describe('scratch directory integrity check (Major 1)', () => {
    // CodeRabbit (3rd review round): these cases used to rename/chmod
    // `resolveSrtConfigScratchDir()`'s own REAL, FIXED, uid-based path --
    // the SAME path a real, concurrently-running embedded-agent worker on
    // this host/uid would be using for its own in-flight `Bash` calls.
    // Renaming it out from under a real worker, even temporarily and even
    // restored in `finally`, could break that worker's in-flight `srt`
    // invocation; a second concurrently-running test process hitting the
    // same path at the same time has the identical problem. These cases
    // now exercise `ensureScratchDirIntegrity` DIRECTLY (the function
    // `prepareSrtInvocation` itself delegates to) against an ISOLATED,
    // test-owned path instead -- never the shared production path.
    async function isolatedTestScratchDir(): Promise<string> {
      const parent = await mkTmp('srt-wrap-toctou-isolated-');
      return join(parent, 'scratch-dir');
    }

    it('refuses when the directory pre-exists as a symlink to a different real directory', async () => {
      const dir = await isolatedTestScratchDir();
      const decoyDir = await mkTmp('srt-wrap-toctou-decoy-');
      await fs.symlink(decoyDir, dir);

      await expect(ensureScratchDirIntegrity(dir)).rejects.toThrow(SandboxScratchDirIntegrityError);
    });

    it('refuses when the directory pre-exists as a real directory with the wrong mode', async () => {
      const dir = await isolatedTestScratchDir();
      await fs.mkdir(dir, { recursive: true });
      await chmod(dir, 0o755);

      await expect(ensureScratchDirIntegrity(dir)).rejects.toThrow(SandboxScratchDirIntegrityError);
    });

    it(
      'refuses when correctly-moded but owned by a different uid ' +
        '(lstat result stubbed for this one case only -- this test environment has no second real OS ' +
        'user account to construct a genuinely different-uid directory with)',
      async () => {
        const dir = await isolatedTestScratchDir();
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const lstatSpy = spyOn(fs, 'lstat').mockImplementation((async (...args: unknown[]) => {
          const real = await REAL_LSTAT(...(args as Parameters<typeof REAL_LSTAT>));
          const faked = Object.create(Object.getPrototypeOf(real), Object.getOwnPropertyDescriptors(real));
          Object.defineProperty(faked, 'uid', { value: Number(real.uid) + 1, enumerable: true, configurable: true });
          return faked;
        }) as typeof fs.lstat);

        try {
          await expect(ensureScratchDirIntegrity(dir)).rejects.toThrow(SandboxScratchDirIntegrityError);
        } finally {
          lstatSpy.mockRestore();
        }
      },
    );

    it('positive control: proceeds normally when the directory is absent or already correct (proves the three refusal cases above are not vacuous)', async () => {
      const dir = await isolatedTestScratchDir();
      await expect(ensureScratchDirIntegrity(dir)).resolves.toBeUndefined();
    });
  });

  // CodeRabbit (3rd review round): a failure AFTER `fs.mkdtemp` succeeds
  // (most concretely, the config-file write) used to leak the per-call
  // `callDir` -- the thrown error propagated with no `cleanup` ever
  // handed back to the caller. Injected via the `writeConfigFileImpl` DI
  // seam rather than engineering a real unwritable path, per the
  // suggestion in the finding itself.
  describe('write-step failure cleanup (CodeRabbit, 3rd review round)', () => {
    it('removes the per-call directory when the config-file write fails, and rethrows the original error unchanged', async () => {
      const wrap = enabledWrap();
      const writeFailure = new Error('simulated config-file write failure');
      let capturedPath: string | undefined;
      const writeConfigFileImpl = async (p: string): Promise<unknown> => {
        capturedPath = p;
        throw writeFailure;
      };

      await expect(prepareSrtInvocation(wrap, 'echo hello', SESSION_DIR, { writeConfigFileImpl })).rejects.toBe(writeFailure);

      expect(capturedPath).toBeDefined();
      const callDir = capturedPath!.slice(0, capturedPath!.lastIndexOf('/'));
      expect(callDir.startsWith(`${resolveSrtConfigScratchDir()}/`)).toBe(true);
      await expect(fs.access(callDir)).rejects.toThrow();
    });

  });
});

// The whole site: `Bash` -> `prepareSrtInvocation` -> the real shim under a
// real bun, with a stand-in for the srt CLI that reports what it was given.
describe('Bash through the sandbox wrap', () => {
  const SANDBOX_PATHS = Bun.resolveSync('@anthropic-ai/sandbox-runtime', import.meta.dir).replace(
    /index\.js$/,
    'sandbox/sandbox-utils.js',
  );

  async function fixture(overrides: { asrtBunPath?: string } = {}) {
    const sessionDir = await realpath(await mkTmp('srt-wrap-session-'));
    const tools = await realpath(await mkTmp('srt-wrap-tools-'));
    const cliPath = join(tools, 'cli.mjs');
    await writeFile(
      cliPath,
      `import 'node:os';
import { normalizePathForSandbox } from ${JSON.stringify(SANDBOX_PATHS)};
const args = process.argv.slice(2);
console.log(JSON.stringify({ cwd: process.cwd(), dot: normalizePathForSandbox('.'), command: args.at(-1) }));
`,
    );
    // Records the directory bun is started in, then is bun.
    const bunPath = join(tools, 'bun');
    await writeFile(bunPath, `#!/bin/sh\npwd -P > "${tools}/started-in"\nexec "${process.execPath}" "$@"\n`);
    await chmod(bunPath, 0o755);
    const wrap = {
      status: 'enabled' as const,
      asrtBunPath: overrides.asrtBunPath ?? bunPath,
      asrtCliPath: cliPath,
      config: emptyConfig(),
      context: { homeDir: '/home/fixture-user', gitCommonDir: null, gitDir: null, gitRedirectFile: null },
    };
    const ctx = { locationPath: sessionDir, bashRules: { deny: [], ask: [], allow: [] }, sandboxWrap: wrap };
    return { sessionDir, tools, cliPath, ctx };
  }

  async function runInFixture(overrides: { asrtBunPath?: string } = {}, prepare?: (sessionDir: string, cliPath: string) => Promise<void>) {
    const { sessionDir, tools, cliPath, ctx } = await fixture(overrides);
    await prepare?.(sessionDir, cliPath);
    // The per-call directory is the one this call makes under the scratch root.
    const made: string[] = [];
    const realMkdtemp = fs.mkdtemp;
    const spy = spyOn(fs, 'mkdtemp').mockImplementation((async (prefix: string) => {
      const dir = await realMkdtemp(prefix);
      made.push(dir);
      return dir;
    }) as typeof fs.mkdtemp);
    try {
      const result = await bashTool.execute({ command: `echo "a b" '-c'` }, ctx);
      expect(made).toHaveLength(1);
      await expect(fs.access(made[0]!)).rejects.toThrow();
      return { result, sessionDir, tools };
    } finally {
      spy.mockRestore();
    }
  }

  it('starts bun in `/`, loads the CLI in the session directory and removes the per-call directory', async () => {
    const { result, sessionDir, tools } = await runInFixture();

    expect(result.ok).toBe(true);
    expect(JSON.parse(result.result as string)).toEqual({
      cwd: sessionDir,
      dot: sessionDir,
      command: `echo "a b" '-c'`,
    });
    expect((await fs.readFile(join(tools, 'started-in'), 'utf-8')).trim()).toBe('/');
  });

  it.each([
    ['bunfig.toml', 'preload = ["./payload.mjs"]\n'],
    ['tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['./payload.mjs'] } } })],
  ])('does not read a %s in the session directory', async (name, content) => {
    let loaded = '';
    let controlLoaded = '';
    const { result, sessionDir } = await runInFixture({}, async (dir, cliPath) => {
      loaded = join(dir, 'loaded');
      await writeFile(join(dir, name), content);
      await writeFile(
        join(dir, 'payload.mjs'),
        `process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(loaded)}, 'loaded');\n`,
      );
      // Control: bun started in that directory reads the file.
      Bun.spawnSync([process.execPath, cliPath], { cwd: dir });
      controlLoaded = await fs.readFile(loaded, 'utf-8');
      await writeFile(loaded, '');
    });

    expect(controlLoaded).toBe('loaded');
    expect(JSON.parse(result.result as string).cwd).toBe(sessionDir);
    expect(await fs.readFile(loaded, 'utf-8')).toBe('');
  });

  it('removes the per-call directory when the spawn fails', async () => {
    const { result } = await runInFixture({ asrtBunPath: '/nonexistent/bun' });

    expect(result.result).toContain('Failed to spawn command');
  });

  it('does not run a relative bun path from the session directory', async () => {
    const { result, sessionDir } = await runInFixture({ asrtBunPath: './local-bun' }, async (dir) => {
      await writeFile(join(dir, 'local-bun'), `#!/bin/sh\ntouch "${dir}/ran"\n`);
      await chmod(join(dir, 'local-bun'), 0o755);
    });

    expect(result.result).toContain('Failed to spawn command');
    await expect(fs.access(join(sessionDir, 'ran'))).rejects.toThrow();
  });
});
