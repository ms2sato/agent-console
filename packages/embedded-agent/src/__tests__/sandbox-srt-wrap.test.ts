import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';
import {
  resolveSrtBinaryPaths,
  buildSrtSandboxWrapContext,
  prepareSrtInvocation,
  resolveSrtConfigScratchDir,
  type BashSandboxWrapContext,
} from '../sandbox-srt-wrap.js';
import { SandboxGitResolutionError } from '../sandbox-context-resolver.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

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
    const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello');

    expect(spawnOverride.bin).toBe(wrap.asrtBunPath);
    expect(spawnOverride.args[0]).toBe(wrap.asrtCliPath);
    expect(spawnOverride.args[1]).toBe('--settings');
    const configFilePath = spawnOverride.args[2];
    expect(spawnOverride.args[3]).toBe('-c');
    expect(spawnOverride.args[4]).toBe('echo hello');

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
    const { cleanup } = await prepareSrtInvocation(wrap, 'echo hello');
    await cleanup();
    await expect(cleanup()).resolves.toBeUndefined();
  });

  it('each invocation writes to a uniquely-named file', async () => {
    const wrap = enabledWrap();
    const a = await prepareSrtInvocation(wrap, 'echo a');
    const b = await prepareSrtInvocation(wrap, 'echo b');
    expect(a.spawnOverride.args[2]).not.toBe(b.spawnOverride.args[2]);
    await a.cleanup();
    await b.cleanup();
  });

  // Finding 3 (Overlay 4): the written config
  // unconditionally deny-writes the FIXED scratch directory, and cleanup
  // removes the whole per-call directory (not merely the file inside it).
  describe('sandbox-config scratch directory (Finding 3)', () => {
    it("writes the config file inside a subdirectory of resolveSrtConfigScratchDir()'s fixed path", async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello');
      const configFilePath = spawnOverride.args[2]!;
      expect(configFilePath.startsWith(`${resolveSrtConfigScratchDir()}/`)).toBe(true);
      await cleanup();
    });

    it('the written config unconditionally denies writing the fixed scratch directory, even when the worker policy aggressively allows /tmp', async () => {
      const wrap = enabledWrap({
        config: emptyConfig({
          filesystem: { denyRead: [], allowRead: [], allowWrite: ['/tmp'], denyWrite: [] },
        }),
      });
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello');
      const configFilePath = spawnOverride.args[2]!;
      const parsed = JSON.parse(await fs.readFile(configFilePath, 'utf-8'));
      expect(parsed.filesystem.allowWrite).toEqual(['/tmp']);
      expect(parsed.filesystem.denyWrite).toContain(resolveSrtConfigScratchDir());
      await cleanup();
    });

    it("cleanup removes the WHOLE per-call directory, not merely the config file inside it", async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello');
      const configFilePath = spawnOverride.args[2]!;
      const callDir = configFilePath.slice(0, configFilePath.lastIndexOf('/'));
      expect(callDir.startsWith(`${resolveSrtConfigScratchDir()}/`)).toBe(true);

      await cleanup();
      await expect(fs.access(configFilePath)).rejects.toThrow();
      await expect(fs.access(callDir)).rejects.toThrow();
    });

    it('the per-call directory is created mode 0700 (defense in depth for the cross-OS-user case)', async () => {
      const wrap = enabledWrap();
      const { spawnOverride, cleanup } = await prepareSrtInvocation(wrap, 'echo hello');
      const configFilePath = spawnOverride.args[2]!;
      const callDir = configFilePath.slice(0, configFilePath.lastIndexOf('/'));
      const stat = await fs.stat(callDir);
      expect(stat.mode & 0o777).toBe(0o700);
      await cleanup();
    });
  });
});
