import { describe, it, expect } from 'bun:test';
import * as path from 'node:path';
import { applyHardeningOverlays } from '../embedded-agent-sandbox-hardening.js';
import type { EmbeddedAgentSandboxConfig } from '../embedded-agent-sandbox-settings.js';

function emptyConfig(): EmbeddedAgentSandboxConfig {
  return {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
  };
}

const HOME = '/home/alice';
const GIT_COMMON = '/srv/repo.git';
const GIT_DIR = '/srv/repo.git/worktrees/w1';
const REDIRECT = '/srv/worktree/.git';

describe('applyHardeningOverlays', () => {
  it('adds all three overlays additively when every context field is present', () => {
    const result = applyHardeningOverlays(emptyConfig(), {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: GIT_DIR,
      gitRedirectFile: REDIRECT,
      sandboxConfigScratchDirs: [],
    });

    expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'hooks'));
    expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'config'));
    expect(result.filesystem.denyWrite).toContain(path.join(GIT_DIR, 'config.worktree'));
    expect(result.filesystem.denyWrite).toContain(REDIRECT);
    expect(result.filesystem.denyRead).toContain(path.join(HOME, '.claude.json'));
    expect(result.filesystem.denyRead).toContain(path.join(HOME, '.ssh'));
  });

  it('dedupes an overlay path already present in the input', () => {
    const config = emptyConfig();
    config.filesystem.denyWrite.push(path.join(GIT_COMMON, 'hooks'));
    config.filesystem.denyRead.push(path.join(HOME, '.ssh'));

    const result = applyHardeningOverlays(config, {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: GIT_DIR,
      gitRedirectFile: REDIRECT,
      sandboxConfigScratchDirs: [],
    });

    expect(result.filesystem.denyWrite.filter((p) => p === path.join(GIT_COMMON, 'hooks'))).toHaveLength(1);
    expect(result.filesystem.denyRead.filter((p) => p === path.join(HOME, '.ssh'))).toHaveLength(1);
  });

  it('deny wins over an existing allow entry for the same path (allow is never read by the overlay, but must not be removed either)', () => {
    const config = emptyConfig();
    config.filesystem.allowWrite.push(path.join(GIT_COMMON, 'hooks'));
    config.filesystem.allowRead.push(path.join(HOME, '.ssh'));

    const result = applyHardeningOverlays(config, {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: GIT_DIR,
      gitRedirectFile: REDIRECT,
      sandboxConfigScratchDirs: [],
    });

    // The allow entry is untouched (overlay never reads/removes allow*)...
    expect(result.filesystem.allowWrite).toContain(path.join(GIT_COMMON, 'hooks'));
    expect(result.filesystem.allowRead).toContain(path.join(HOME, '.ssh'));
    // ...but deny also carries the same path, so a deny-over-allow consumer
    // (ASRT, the SDK sandbox) sees both and the deny wins downstream.
    expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'hooks'));
    expect(result.filesystem.denyRead).toContain(path.join(HOME, '.ssh'));
  });

  it('omits the git-metadata overlay entirely when gitCommonDir and gitDir are both null', () => {
    const result = applyHardeningOverlays(emptyConfig(), {
      homeDir: HOME,
      gitCommonDir: null,
      gitDir: null,
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [],
    });

    expect(result.filesystem.denyWrite).toEqual([]);
    // Home overlays still apply regardless of git state.
    expect(result.filesystem.denyRead).toContain(path.join(HOME, '.claude.json'));
    expect(result.filesystem.denyRead).toContain(path.join(HOME, '.ssh'));
  });

  it('gates gitCommonDir and gitDir independently', () => {
    const result = applyHardeningOverlays(emptyConfig(), {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: null,
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [],
    });

    expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'hooks'));
    expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'config'));
    expect(result.filesystem.denyWrite).not.toContain(path.join(GIT_DIR, 'config.worktree'));
  });

  it('omits the redirect-file overlay when gitRedirectFile is null (plain clone)', () => {
    const result = applyHardeningOverlays(emptyConfig(), {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: GIT_DIR,
      gitRedirectFile: null,
      sandboxConfigScratchDirs: [],
    });

    expect(result.filesystem.denyWrite).not.toContain(REDIRECT);
  });

  it('never touches network, bashRules, or enabled', () => {
    const config = emptyConfig();
    config.network.allowedDomains.push('example.com');
    config.bashRules.allow.push('git *');
    config.enabled = false;

    const result = applyHardeningOverlays(config, {
      homeDir: HOME,
      gitCommonDir: GIT_COMMON,
      gitDir: GIT_DIR,
      gitRedirectFile: REDIRECT,
      sandboxConfigScratchDirs: [],
    });

    expect(result.network).toEqual(config.network);
    expect(result.bashRules).toEqual(config.bashRules);
    expect(result.enabled).toBe(false);
    // Never writes the socket-wide allow (Overlay 1: absence-by-construction).
    expect('allowAllUnixSockets' in result.network).toBe(false);
  });

  describe('Overlay 4: protect every known sandbox-config scratch directory (Finding 3, widened by Major 2)', () => {
    const SCRATCH_DIR = '/tmp/agent-console-srt-configs-1000';
    const OTHER_SCRATCH_DIR = '/tmp/agent-console-srt-configs-1001';
    const GATEWAY_SCRATCH_DIR = '/var/lib/agent-console/sandbox-configs';

    it('adds a single sandboxConfigScratchDirs entry to denyWrite', () => {
      const result = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [SCRATCH_DIR],
      });

      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    it('adds every entry of a multi-root list unconditionally (Major 2: a consumer protects every KNOWN root, not only its own)', () => {
      const result = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [SCRATCH_DIR, OTHER_SCRATCH_DIR, GATEWAY_SCRATCH_DIR],
      });

      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toContain(OTHER_SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toContain(GATEWAY_SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toHaveLength(3);
    });

    it('omits it entirely when the list is empty (D2 with no sibling roots known: no file-backed config to protect)', () => {
      const result = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [],
      });

      expect(result.filesystem.denyWrite).toEqual([]);
    });

    it('is gated independently of the git-metadata overlays (present alongside an omitted git overlay, and vice versa)', () => {
      const withScratchNoGit = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [SCRATCH_DIR],
      });
      expect(withScratchNoGit.filesystem.denyWrite).toEqual([SCRATCH_DIR]);

      const withGitNoScratch = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: GIT_COMMON,
        gitDir: GIT_DIR,
        gitRedirectFile: REDIRECT,
        sandboxConfigScratchDirs: [],
      });
      expect(withGitNoScratch.filesystem.denyWrite).not.toContain(SCRATCH_DIR);
    });

    it('dedupes a scratch-dir path already present in the input', () => {
      const config = emptyConfig();
      config.filesystem.denyWrite.push(SCRATCH_DIR);

      const result = applyHardeningOverlays(config, {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [SCRATCH_DIR],
      });

      expect(result.filesystem.denyWrite.filter((p) => p === SCRATCH_DIR)).toHaveLength(1);
    });

    it('deny wins over an existing allow entry for the same path -- an aggressively permissive allowWrite (e.g. covering /tmp) does not remove the denial', () => {
      const config = emptyConfig();
      config.filesystem.allowWrite.push('/tmp');

      const result = applyHardeningOverlays(config, {
        homeDir: HOME,
        gitCommonDir: null,
        gitDir: null,
        gitRedirectFile: null,
        sandboxConfigScratchDirs: [SCRATCH_DIR],
      });

      // allowWrite is passed through unchanged -- the overlay never reads it.
      expect(result.filesystem.allowWrite).toContain('/tmp');
      // ...but denyWrite also carries the scratch dir, so a deny-over-allow
      // consumer (ASRT) sees both and the deny wins downstream.
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    it('combines with Overlays 2/3 in one call, with no cross-overlay duplication', () => {
      const result = applyHardeningOverlays(emptyConfig(), {
        homeDir: HOME,
        gitCommonDir: GIT_COMMON,
        gitDir: GIT_DIR,
        gitRedirectFile: REDIRECT,
        sandboxConfigScratchDirs: [SCRATCH_DIR],
      });

      expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'hooks'));
      expect(result.filesystem.denyWrite).toContain(path.join(GIT_COMMON, 'config'));
      expect(result.filesystem.denyWrite).toContain(path.join(GIT_DIR, 'config.worktree'));
      expect(result.filesystem.denyWrite).toContain(REDIRECT);
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toHaveLength(5);
    });
  });
});
