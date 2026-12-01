import { describe, it, expect } from 'bun:test';
import {
  buildAsrtSandboxConfig,
  resolveSrtConfigScratchDirForUid,
  type BuildAsrtSandboxConfigOpts,
} from '../embedded-agent-sandbox-runtime.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import * as os from 'node:os';
import * as path from 'node:path';

const CWD = '/some/worktree';
const HOME_DIR = '/home/fixture-target-user';

/** Plain (non-worktree) clone fixture: the git common dir and the git dir are the SAME path, `<cwd>/.git`. */
const PLAIN_GIT_DIR = path.join(CWD, '.git');

/** Linked-worktree fixture: the git dir is a DIFFERENT path from `<cwd>/.git` (the main repo's per-worktree directory), and the common dir is the main repo's own `.git`. */
const LINKED_GIT_COMMON_DIR = '/some/main-repo/.git';
const LINKED_GIT_DIR = '/some/main-repo/.git/worktrees/fixture-worktree';

/** Overlay 4's fixture anchor (Finding 3). */
const SCRATCH_DIR = '/var/lib/agent-console/sandbox-configs';

function defaultOpts(overrides: Partial<BuildAsrtSandboxConfigOpts> = {}): BuildAsrtSandboxConfigOpts {
  return {
    homeDir: HOME_DIR,
    gitCommonDir: PLAIN_GIT_DIR,
    gitDir: PLAIN_GIT_DIR,
    // Plain clone default: no redirect file (the caller already resolved
    // this as `null` -- `buildAsrtSandboxConfig` is now a pure pass-through,
    // see the "delegates to the shared applyHardeningOverlays core" describe
    // block below).
    gitRedirectFile: null,
    sandboxConfigScratchDirs: [SCRATCH_DIR],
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

describe('resolveSrtConfigScratchDirForUid (Major 2 cross-package duplication)', () => {
  it('joins os.tmpdir() with the fixed agent-console-srt-configs-<uid> segment, matching PR E\'s own formula', () => {
    expect(resolveSrtConfigScratchDirForUid(1000)).toBe(path.join(os.tmpdir(), 'agent-console-srt-configs-1000'));
  });

  it('is a pure function of uid -- two calls with the same uid return the same path', () => {
    expect(resolveSrtConfigScratchDirForUid(4242)).toBe(resolveSrtConfigScratchDirForUid(4242));
  });

  it('differs for different uids', () => {
    expect(resolveSrtConfigScratchDirForUid(1000)).not.toBe(resolveSrtConfigScratchDirForUid(1001));
  });
});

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

    const result = buildAsrtSandboxConfig(config, defaultOpts());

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

      const result = buildAsrtSandboxConfig(config, defaultOpts());

      expect((result.network as Record<string, unknown>).allowAllUnixSockets).toBeUndefined();
    });

    it('never reads/sets any of the representative "never sets" fields', () => {
      const config = emptyConfig({ enabled: true });
      const result = buildAsrtSandboxConfig(config, defaultOpts()) as unknown as Record<string, unknown>;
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

  describe("Overlay 2: protect this worktree's git metadata", () => {
    describe('plain (non-worktree) clone: gitCommonDir === gitDir === <cwd>/.git', () => {
      const hooksPath = path.join(PLAIN_GIT_DIR, 'hooks');
      const configPath = path.join(PLAIN_GIT_DIR, 'config');
      const worktreeConfigPath = path.join(PLAIN_GIT_DIR, 'config.worktree');

      it('adds the common-dir hooks/config and config.worktree, with no duplicate whole-.git-directory entry', () => {
        const result = buildAsrtSandboxConfig(emptyConfig(), defaultOpts());
        expect(result.filesystem.denyWrite).toContain(hooksPath);
        expect(result.filesystem.denyWrite).toContain(configPath);
        expect(result.filesystem.denyWrite).toContain(worktreeConfigPath);
        // The whole `.git` directory must NOT be denied here: ASRT denies a
        // directory path recursively, so denying `<cwd>/.git` for a plain
        // clone would block every legitimate write under it (git's own
        // objects/refs/index), not just hooks/config.
        expect(result.filesystem.denyWrite).not.toContain(PLAIN_GIT_DIR);
      });

      it('does not duplicate a hardened path already present in the input', () => {
        const config = emptyConfig({
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [configPath] },
        });
        const result = buildAsrtSandboxConfig(config, defaultOpts());
        const occurrences = result.filesystem.denyWrite.filter((p) => p === configPath);
        expect(occurrences).toHaveLength(1);
        expect(result.filesystem.denyWrite).toContain(hooksPath);
      });

      it('deny still wins when allowWrite names the same hardened path', () => {
        const config = emptyConfig({
          filesystem: { denyRead: [], allowRead: [], allowWrite: [hooksPath, configPath], denyWrite: [] },
        });
        const result = buildAsrtSandboxConfig(config, defaultOpts());
        expect(result.filesystem.denyWrite).toContain(hooksPath);
        expect(result.filesystem.denyWrite).toContain(configPath);
        // allowWrite is passed through unchanged -- the overlay never reads it.
        expect(result.filesystem.allowWrite).toEqual([hooksPath, configPath]);
      });
    });

    describe('linked worktree: gitDir differs from <cwd>/.git', () => {
      const opts = defaultOpts({
        gitCommonDir: LINKED_GIT_COMMON_DIR,
        gitDir: LINKED_GIT_DIR,
        gitRedirectFile: path.join(CWD, '.git'),
      });
      const commonHooksPath = path.join(LINKED_GIT_COMMON_DIR, 'hooks');
      const commonConfigPath = path.join(LINKED_GIT_COMMON_DIR, 'config');
      const perWorktreeConfigPath = path.join(LINKED_GIT_DIR, 'config.worktree');
      const cwdDotGit = path.join(CWD, '.git');

      it('adds the MAIN repository\'s shared hooks/config, the per-worktree config.worktree, AND the <cwd>/.git pointer file', () => {
        const result = buildAsrtSandboxConfig(emptyConfig(), opts);
        expect(result.filesystem.denyWrite).toContain(commonHooksPath);
        expect(result.filesystem.denyWrite).toContain(commonConfigPath);
        expect(result.filesystem.denyWrite).toContain(perWorktreeConfigPath);
        // `<cwd>/.git` is a FILE (a `gitdir:` redirect) in this case --
        // denying it closes the bypass of rewriting it to repoint
        // `gitdir:` elsewhere, which would redirect which hooks/config
        // apply and defeat the two denies above.
        expect(result.filesystem.denyWrite).toContain(cwdDotGit);
      });

      it('never denies the literal <cwd>/.git/hooks or <cwd>/.git/config paths (they do not exist for a linked worktree)', () => {
        const result = buildAsrtSandboxConfig(emptyConfig(), opts);
        expect(result.filesystem.denyWrite).not.toContain(path.join(CWD, '.git', 'hooks'));
        expect(result.filesystem.denyWrite).not.toContain(path.join(CWD, '.git', 'config'));
      });
    });
  });

  describe("Overlay 3: protect this user's Claude Code identity and SSH material", () => {
    const claudeJsonPath = path.join(HOME_DIR, '.claude.json');
    const sshPath = path.join(HOME_DIR, '.ssh');

    it('adds both hardened paths when denyRead starts empty, resolved from the CALLER-supplied homeDir (never os.homedir())', () => {
      const result = buildAsrtSandboxConfig(emptyConfig(), defaultOpts());
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
      expect(result.filesystem.denyRead).toContain(sshPath);
    });

    it('uses a DIFFERENT homeDir when the caller passes one (the elevated-target-user case)', () => {
      const otherHomeDir = '/home/a-completely-different-target-user';
      const result = buildAsrtSandboxConfig(emptyConfig(), defaultOpts({ homeDir: otherHomeDir }));
      expect(result.filesystem.denyRead).toContain(path.join(otherHomeDir, '.claude.json'));
      expect(result.filesystem.denyRead).toContain(path.join(otherHomeDir, '.ssh'));
      expect(result.filesystem.denyRead).not.toContain(claudeJsonPath);
      expect(result.filesystem.denyRead).not.toContain(sshPath);
    });

    it('does not duplicate a hardened path already present in the input', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [sshPath], allowRead: [], allowWrite: [], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, defaultOpts());
      const occurrences = result.filesystem.denyRead.filter((p) => p === sshPath);
      expect(occurrences).toHaveLength(1);
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
    });

    it('deny still wins when allowRead names the same hardened path', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [claudeJsonPath, sshPath], allowWrite: [], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, defaultOpts());
      expect(result.filesystem.denyRead).toContain(claudeJsonPath);
      expect(result.filesystem.denyRead).toContain(sshPath);
      // allowRead is passed through unchanged -- the overlay never reads it.
      expect(result.filesystem.allowRead).toEqual([claudeJsonPath, sshPath]);
    });
  });

  describe('delegates to the shared applyHardeningOverlays core (Layer 2 PR D2, #2359)', () => {
    it('combines Overlay 2 (linked worktree), Overlay 3, and Overlay 4 in one call, with no cross-overlay duplication', () => {
      const opts = defaultOpts({
        gitCommonDir: LINKED_GIT_COMMON_DIR,
        gitDir: LINKED_GIT_DIR,
        gitRedirectFile: path.join(CWD, '.git'),
      });
      const result = buildAsrtSandboxConfig(emptyConfig(), opts);

      // Overlay 2's three write targets.
      expect(result.filesystem.denyWrite).toContain(path.join(LINKED_GIT_COMMON_DIR, 'hooks'));
      expect(result.filesystem.denyWrite).toContain(path.join(LINKED_GIT_COMMON_DIR, 'config'));
      expect(result.filesystem.denyWrite).toContain(path.join(LINKED_GIT_DIR, 'config.worktree'));
      expect(result.filesystem.denyWrite).toContain(path.join(CWD, '.git'));
      // Overlay 4's own write target, in the SAME call.
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
      // Overlay 3's two read targets, in the SAME call.
      expect(result.filesystem.denyRead).toContain(path.join(HOME_DIR, '.claude.json'));
      expect(result.filesystem.denyRead).toContain(path.join(HOME_DIR, '.ssh'));
      // Each hardened array stays exactly as long as its own overlay's
      // additions -- no accidental cross-contamination between the write
      // and read targets the overlays add.
      expect(result.filesystem.denyWrite).toHaveLength(5);
      expect(result.filesystem.denyRead).toHaveLength(2);
    });
  });

  describe('Overlay 4: protect the shared sandbox-config scratch directory (Finding 3)', () => {
    it('always adds sandboxConfigScratchDir to denyWrite -- this gateway always has a file-backed config to protect when it reaches this mapper', () => {
      const result = buildAsrtSandboxConfig(emptyConfig(), defaultOpts());
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    it('deny still wins when allowWrite aggressively names /tmp (the directory the scratch dir itself lives under)', () => {
      const config = emptyConfig({
        filesystem: { denyRead: [], allowRead: [], allowWrite: ['/tmp'], denyWrite: [] },
      });
      const result = buildAsrtSandboxConfig(config, defaultOpts());
      expect(result.filesystem.allowWrite).toEqual(['/tmp']);
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
    });

    // Major 2: this gateway's `sandboxConfigScratchDirs` is a LIST now --
    // its own root PLUS PR E's own known root for the target uid.
    it('denies every entry of a multi-root list unconditionally (Major 2)', () => {
      const PR_E_SCRATCH_DIR = '/tmp/agent-console-srt-configs-1000';
      const result = buildAsrtSandboxConfig(
        emptyConfig(),
        defaultOpts({ sandboxConfigScratchDirs: [SCRATCH_DIR, PR_E_SCRATCH_DIR] }),
      );
      expect(result.filesystem.denyWrite).toContain(SCRATCH_DIR);
      expect(result.filesystem.denyWrite).toContain(PR_E_SCRATCH_DIR);
    });
  });
});
