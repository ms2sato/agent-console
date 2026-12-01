import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import {
  writeSandboxConfigFile,
  deleteSandboxConfigFileSafely,
  resolveSandboxConfigScratchDir,
} from '../sandbox-config-file.js';
import { getConfigDir } from '../config.js';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';

const SAMPLE_CONFIG: SandboxRuntimeConfig = {
  filesystem: { denyRead: ['/a'], allowRead: [], allowWrite: [], denyWrite: ['/b'] },
  network: { allowedDomains: ['example.com'], deniedDomains: [] },
};

describe('writeSandboxConfigFile / deleteSandboxConfigFileSafely', () => {
  beforeEach(() => {
    setupMemfs({ [`${getConfigDir()}/.keep`]: '' });
  });
  afterEach(() => {
    cleanupMemfs();
  });

  it('writes the config JSON byte for byte, at a path under <AGENT_CONSOLE_HOME>/sandbox-configs/', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);

    expect(filePath.startsWith(`${getConfigDir()}/sandbox-configs/`)).toBe(true);
    expect(filePath.endsWith('.json')).toBe(true);
    const content = fs.readFileSync(filePath, 'utf-8');
    expect(JSON.parse(content)).toEqual(SAMPLE_CONFIG);
  });

  it('is world-readable (mode 0o644), so the target OS user can read it', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);
    const mode = fs.statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o644);
  });

  it('each call gets a unique path (no collision between concurrent commands)', async () => {
    const a = await writeSandboxConfigFile(SAMPLE_CONFIG);
    const b = await writeSandboxConfigFile(SAMPLE_CONFIG);
    expect(a).not.toBe(b);
  });

  it('creates the sandbox-configs directory when it does not already exist', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);
    expect(fs.existsSync(`${getConfigDir()}/sandbox-configs`)).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('deleteSandboxConfigFileSafely removes the file', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);
    await deleteSandboxConfigFileSafely(filePath);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('deleteSandboxConfigFileSafely does not throw on a double delete', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);
    await deleteSandboxConfigFileSafely(filePath);
    await expect(deleteSandboxConfigFileSafely(filePath)).resolves.toBeUndefined();
  });

  it('deleteSandboxConfigFileSafely does not throw on a nonexistent path', async () => {
    await expect(
      deleteSandboxConfigFileSafely(`${getConfigDir()}/sandbox-configs/does-not-exist.json`),
    ).resolves.toBeUndefined();
  });

  // Finding 3 (Overlay 4): this export is the single
  // source of the FIXED scratch-dir path `caller-command-execution.ts`
  // passes into `buildAsrtSandboxConfig` as `sandboxConfigScratchDir` --
  // it must stay in lockstep with where `writeSandboxConfigFile` actually
  // writes, or the overlay would protect the WRONG directory.
  it('resolveSandboxConfigScratchDir matches the directory writeSandboxConfigFile actually writes under', async () => {
    const filePath = await writeSandboxConfigFile(SAMPLE_CONFIG);
    expect(resolveSandboxConfigScratchDir()).toBe(`${getConfigDir()}/sandbox-configs`);
    expect(filePath.startsWith(`${resolveSandboxConfigScratchDir()}/`)).toBe(true);
  });
});
