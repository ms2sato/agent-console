import { describe, it, expect } from 'bun:test';
import { buildAsrtSandboxConfig } from '../embedded-agent-sandbox-runtime.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import * as path from 'node:path';
import { homedir } from 'node:os';

const CWD = '/some/worktree';

function emptyConfig(overrides: Partial<EmbeddedAgentSandboxConfig> = {}): EmbeddedAgentSandboxConfig {
  return {
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
    ...overrides,
  };
}

describe('buildAsrtSandboxConfig', () => {
  it('passes through filesystem/network arrays unconditionally', () => {
    const config = emptyConfig({
      filesystem: {
        denyRead: ['/a'],
        allowRead: ['/b'],
        allowWrite: ['/c'],
        denyWrite: ['/d'],
      },
      network: { allowedDomains: ['example.com'], deniedDomains: ['evil.com'] },
    });

    const result = buildAsrtSandboxConfig(config, { cwd: CWD });

    expect(result.filesystem.allowRead).toEqual(['/b']);
    expect(result.filesystem.allowWrite).toEqual(['/c']);
    expect(result.network.allowedDomains).toEqual(['example.com']);
    expect(result.network.deniedDomains).toEqual(['evil.com']);
    // denyRead/denyWrite are asserted separately below (the overlays add to
    // them), but the pass-through members must still be present.
    expect(result.filesystem.denyRead).toContain('/a');
    expect(result.filesystem.denyWrite).toContain('/d');
  });

  describe('Overlay 1: never widen the Unix-socket-wide allow', () => {
    it('never sets network.allowAllUnixSockets, even with every field at an extreme', () => {
      const config: EmbeddedAgentSandboxConfig = {
        enabled: true,
        filesystem: {
          denyRead: Array.from({ length: 50 }, (_unused, i) => `/deny-read-${i}`),
          allowRead: Array.from({ length: 50 }, (_unused, i) => `/allow-read-${i}`),
          allowWrite: Array.from({ length: 50 }, (_unused, i) => `/allow-write-${i}`),
          denyWrite: Array.from({ length: 50 }, (_unused, i) => `/deny-write-${i}`),
        },
        network: {
          allowedDomains: Array.from({ length: 50 }, (_unused, i) => `allowed-${i}.example.com`),
          deniedDomains: Array.from({ length: 50 }, (_unused, i) => `denied-${i}.example.com`),
        },
        bashRules: { deny: ['rm -rf /'], allow: ['*'], ask: ['sudo *'] },
      };

      const result = buildAsrtSandboxConfig(config, { cwd: CWD });

      expect((result.network as Record<string, unknown>).allowAllUnixSockets).toBeUndefined();
    });

    it('never reads/sets any of the representative "never sets" fields', () => {
      const config = emptyConfig({ enabled: true });
      const result = buildAsrtSandboxConfig(config, { cwd: CWD }) as unknown as Record<string, unknown>;
      const network = result.network as Record<string, unknown>;

      // Representative subset of the mapping table's consolidated
      // "never sets" list (the full list lives in
      // docs/design/embedded-agent-os-sandbox.md's mapping table).
      expect(result.credentials).toBeUndefined();
      expect(result.seccomp).toBeUndefined();
      expect(network.allowAllUnixSockets).toBeUndefined();
      expect(network.mitmProxy).toBeUndefined();
      expect((result.filesystem as Record<string, unknown>).allowGitConfig).toBeUndefined();
    });
  });

  describe('Overlay 2: protect this worktree\'s git metadata', () => {
    const hooksPath = path.join(CWD, '.git', 'hooks');
    const configPath = path.join(CWD, '.git', 'config');

    it('adds both hardened paths when denyWrite starts empty', () => {
      const result = buildAsrtSandboxConfig(emptyConfig(), { cwd: CWD });
      expect(result.filesystem.denyWrite).toContain(hooksPath);
      expect(result.filesystem.denyWrite).toContain(configPath);
    });

    it('does not duplicate a hardened path already present in the input', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [configPath] },
      });
      const result = buildAsrtSandboxConfig(config, { cwd: CWD });
      const occurrences = result.filesystem.denyWrite.filter((p) => p === configPath);
      expect(occurrences).toHaveLength(1);
      expect(result.filesystem.denyWrite).toContain(hooksPath);
    });

    it('deny still wins when allowWrite names the same hardened path', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [], allowWrite: [hooksPath, configPath], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, { cwd: CWD });
      expect(result.filesystem.denyWrite).toContain(hooksPath);
      expect(result.filesystem.denyWrite).toContain(configPath);
      // allowWrite is passed through unchanged -- the overlay never reads it.
      expect(result.filesystem.allowWrite).toEqual([hooksPath, configPath]);
    });
  });

  describe("Overlay 3: protect this user's Claude Code identity and SSH material", () => {
    const claudeJsonPath = path.join(homedir(), '.claude.json');
    const sshPath = path.join(homedir(), '.ssh');

    it('adds both hardened paths when denyRead starts empty', () => {
      const result = buildAsrtSandboxConfig(emptyConfig(), { cwd: CWD });
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
      expect(result.filesystem.denyRead).toContain(sshPath);
    });

    it('does not duplicate a hardened path already present in the input', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [sshPath], allowRead: [], allowWrite: [], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, { cwd: CWD });
      const occurrences = result.filesystem.denyRead.filter((p) => p === sshPath);
      expect(occurrences).toHaveLength(1);
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
    });

    it('deny still wins when allowRead names the same hardened path', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [claudeJsonPath, sshPath], allowWrite: [], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, { cwd: CWD });
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
      expect(result.filesystem.denyRead).toContain(sshPath);
      // allowRead is passed through unchanged -- the overlay never reads it.
      expect(result.filesystem.allowRead).toEqual([claudeJsonPath, sshPath]);
    });
  });
});
