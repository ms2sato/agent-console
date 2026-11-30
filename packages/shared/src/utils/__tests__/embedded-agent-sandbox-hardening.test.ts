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
    });

    expect(result.network).toEqual(config.network);
    expect(result.bashRules).toEqual(config.bashRules);
    expect(result.enabled).toBe(false);
    // Never writes the socket-wide allow (Overlay 1: absence-by-construction).
    expect('allowAllUnixSockets' in result.network).toBe(false);
  });
});
