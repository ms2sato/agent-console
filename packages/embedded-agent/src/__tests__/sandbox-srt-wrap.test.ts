import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';
import {
  resolveSrtBinaryPaths,
  buildSrtSandboxWrapContext,
  prepareSrtInvocation,
  type BashSandboxWrapContext,
} from '../sandbox-srt-wrap.js';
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
});
