import { describe, it, expect } from 'bun:test';
import * as path from 'node:path';
import { buildSrtSandboxConfig } from '../sandbox-srt-config.js';
import type { SandboxContext } from '../sandbox-context-resolver.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

const CWD = '/some/worktree';
const HOME_DIR = '/home/fixture-user';

/** Plain (non-worktree) clone fixture: gitCommonDir === gitDir === `<cwd>/.git`, no redirect file. */
const PLAIN_GIT_DIR = path.join(CWD, '.git');

/** Overlay 4's fixture anchor (Finding 3). */
const SCRATCH_DIR = '/tmp/agent-console-srt-configs-1000';

function defaultContext(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    homeDir: HOME_DIR,
    gitCommonDir: PLAIN_GIT_DIR,
    gitDir: PLAIN_GIT_DIR,
    gitRedirectFile: null,
    ...overrides,
  };
}

function emptyConfig(overrides: Partial<EmbeddedAgentSandboxConfig> = {}): EmbeddedAgentSandboxConfig {
  return {
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
    ...overrides,
  };
}

describe('buildSrtSandboxConfig', () => {
  it('passes through filesystem/network arrays unconditionally', () => {
    const config = emptyConfig({
      filesystem: { denyRead: ['/a'], allowRead: ['/b'], allowWrite: ['/c'], denyWrite: ['/d'] },
      network: { allowedDomains: ['example.com'], deniedDomains: ['evil.com'] },
    });

    const result = buildSrtSandboxConfig(config, defaultContext(), [SCRATCH_DIR]);

    expect(result.filesystem.allowRead).toEqual(['/b']);
    expect(result.filesystem.allowWrite).toEqual(['/c']);
    expect(result.network.allowedDomains).toEqual(['example.com']);
    expect(result.network.deniedDomains).toEqual(['evil.com']);
    expect(result.filesystem.denyRead).toContain('/a');
    expect(result.filesystem.denyWrite).toContain('/d');
  });

  it('applies the three hardening overlays (home + git-common-dir/git-dir)', () => {
    const result = buildSrtSandboxConfig(emptyConfig(), defaultContext(), [SCRATCH_DIR]);
    expect(result.filesystem.denyRead).toContain(path.join(HOME_DIR, '.claude.json'));
    expect(result.filesystem.denyRead).toContain(path.join(HOME_DIR, '.ssh'));
    expect(result.filesystem.denyWrite).toContain(path.join(PLAIN_GIT_DIR, 'hooks'));
    expect(result.filesystem.denyWrite).toContain(path.join(PLAIN_GIT_DIR, 'config'));
    expect(result.filesystem.denyWrite).toContain(path.join(PLAIN_GIT_DIR, 'config.worktree'));
  });

  it('a linked worktree context denies the gitdir-redirect-file overlay too', () => {
    const worktreeDir = '/some/linked-worktree';
    const result = buildSrtSandboxConfig(
      emptyConfig(),
      defaultContext({
        gitCommonDir: '/some/main-repo/.git',
        gitDir: '/some/main-repo/.git/worktrees/fixture-worktree',
        gitRedirectFile: path.join(worktreeDir, '.git'),
      }),
      [SCRATCH_DIR],
    );
    expect(result.filesystem.denyWrite).toContain(path.join(worktreeDir, '.git'));
  });

  it('a null git context (not a git repository) applies only the home and scratch-dir overlays', () => {
    const result = buildSrtSandboxConfig(
      emptyConfig(),
      defaultContext({ gitCommonDir: null, gitDir: null, gitRedirectFile: null }),
      [SCRATCH_DIR],
    );
    expect(result.filesystem.denyRead).toContain(path.join(HOME_DIR, '.ssh'));
    // Overlay 4 (the scratch dir) still applies even with no git overlay.
    expect(result.filesystem.denyWrite).toEqual([SCRATCH_DIR]);
  });

  describe('explicit scalar overlays (Decision 3, Issue #2365)', () => {
    it('always sets filesystem.disabled: false and network.allowAllUnixSockets: false, regardless of input', () => {
      const config: EmbeddedAgentSandboxConfig = {
        enabled: true,
        filesystem: {
          denyRead: ['/deny-read'],
          allowRead: ['/allow-read'],
          allowWrite: ['/allow-write'],
          denyWrite: ['/deny-write'],
        },
        network: { allowedDomains: ['allowed.example.com'], deniedDomains: ['denied.example.com'] },
        bashRules: { deny: ['rm -rf /'], allow: ['*'], ask: ['sudo *'] },
      };

      const result = buildSrtSandboxConfig(config, defaultContext(), [SCRATCH_DIR]);

      expect(result.filesystem.disabled).toBe(false);
      expect(result.network.allowAllUnixSockets).toBe(false);
    });

    it('never sets network.strictAllowlist -- the bare srt invocation is fail-closed by construction (no --control-fd, no SandboxAskCallback)', () => {
      const result = buildSrtSandboxConfig(
        emptyConfig({ enabled: true }),
        defaultContext(),
        [SCRATCH_DIR],
      ) as unknown as Record<string, unknown>;
      const network = result.network as Record<string, unknown>;
      expect('strictAllowlist' in network).toBe(false);
    });

    it('never carries a bashRules field -- ASRT has no such concept', () => {
      const result = buildSrtSandboxConfig(
        emptyConfig({ bashRules: { deny: ['rm -rf /'], allow: [], ask: [] } }),
        defaultContext(),
        [SCRATCH_DIR],
      ) as unknown as Record<string, unknown>;
      expect('bashRules' in result).toBe(false);
    });
  });

  describe('Overlay 4: protect the shared sandbox-config scratch directory (Finding 3)', () => {
    it('always adds sandboxConfigScratchDir to denyWrite', () => {
      const result = buildSrtSandboxConfig(emptyConfig(), defaultContext(), [SCRATCH_DIR]);
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    it('deny still wins when allowWrite aggressively names /tmp (the directory the scratch dir itself lives under)', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [], allowWrite: ['/tmp'], denyWrite: [] },
      });
      const result = buildSrtSandboxConfig(config, defaultContext(), [SCRATCH_DIR]);
      expect(result.filesystem.allowWrite).toEqual(['/tmp']);
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    it('combines with the git overlays in one call, with no cross-overlay duplication', () => {
      const worktreeDir = '/some/linked-worktree';
      const result = buildSrtSandboxConfig(
        emptyConfig(),
        defaultContext({
          gitCommonDir: '/some/main-repo/.git',
          gitDir: '/some/main-repo/.git/worktrees/fixture-worktree',
          gitRedirectFile: path.join(worktreeDir, '.git'),
        }),
        [SCRATCH_DIR],
      );
      expect(result.filesystem.denyWrite).toContain(path.join('/some/main-repo/.git', 'hooks'));
      expect(result.filesystem.denyWrite).toContain(path.join('/some/main-repo/.git', 'config'));
      expect(result.filesystem.denyWrite).toContain(
        path.join('/some/main-repo/.git/worktrees/fixture-worktree', 'config.worktree'),
      );
      expect(result.filesystem.denyWrite).toContain(path.join(worktreeDir, '.git'));
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toHaveLength(5);
    });
  });
});
