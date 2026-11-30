/**
 * Maps a resolved {@link EmbeddedAgentSandboxConfig} to the real ASRT
 * (`@anthropic-ai/sandbox-runtime`) config type, `SandboxRuntimeConfig`.
 * See `docs/design/embedded-agent-os-sandbox.md`'s "Mapping table" and "The
 * three hardening overlays" sections for the full rationale -- this module
 * is a direct implementation of those sections, not a re-derivation.
 *
 * The three hardening overlays are applied UNCONDITIONALLY, after the
 * pass-through mapping, so a permissive `allow*` entry in the resolved
 * policy can never undo them: the overlay functions only ever ADD to
 * `denyRead`/`denyWrite` via a `Set`, and never read `allowRead`/`allowWrite`
 * at all.
 *
 * This module is DELIBERATELY PURE and synchronous: every path it needs
 * (the target user's home directory, the git common/worktree directories)
 * is resolved by the CALLER (`caller-command-execution.ts`'s
 * `spawnCallerCommand`) and passed in via {@link BuildAsrtSandboxConfigOpts}.
 * Earlier revisions called `os.homedir()` directly here, which is the
 * GATEWAY (server) process's own home -- never the target OS user's --
 * on the elevated branch; see the design doc's Overlay 3 section for the
 * corrected rationale.
 */
import * as path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

export interface BuildAsrtSandboxConfigOpts {
  /** The command's own working directory (Overlay 2's anchor). */
  cwd: string;
  /**
   * Home directory of the OS user the wrapped command actually runs as
   * (Overlay 3's anchor) -- resolved by the caller, NEVER by calling
   * `os.homedir()` inside this module (see this file's header comment).
   */
  homeDir: string;
  /**
   * The git COMMON directory for `cwd` (`git rev-parse --git-common-dir`,
   * resolved by the caller AS THE TARGET USER). For a plain (non-worktree)
   * clone this equals `path.join(cwd, '.git')`; for a linked worktree it is
   * the MAIN repository's shared `.git` directory, which is where the
   * real `hooks/` and `config` this overlay must protect actually live.
   */
  gitCommonDir: string;
  /**
   * The git directory for `cwd` ITSELF (`git rev-parse --git-dir`,
   * resolved by the caller AS THE TARGET USER). Equal to `gitCommonDir`
   * for a plain clone; for a linked worktree this is the per-worktree
   * directory under `<gitCommonDir>/worktrees/<name>` -- the anchor for
   * that worktree's own `config.worktree` override file.
   */
  gitDir: string;
}

/**
 * Builds `SandboxRuntimeConfig` from a resolved `EmbeddedAgentSandboxConfig`.
 *
 * Deliberately does NOT read or set `network.allowAllUnixSockets` (Overlay 1)
 * -- the field simply never appears as a write target anywhere in this
 * function, so there is no input shape that could make it truthy on the
 * output. Every other field in `SandboxRuntimeConfig`'s "never sets" list
 * (`docs/design/embedded-agent-os-sandbox.md`'s mapping table) is likewise
 * never written here, which leaves it `undefined` on the returned object.
 */
export function buildAsrtSandboxConfig(
  config: EmbeddedAgentSandboxConfig,
  opts: BuildAsrtSandboxConfigOpts,
): SandboxRuntimeConfig {
  const { cwd, homeDir, gitCommonDir, gitDir } = opts;

  // Overlay 2: protect this worktree's shared git metadata. `gitCommonDir`
  // and `gitDir` are ABSOLUTE paths the caller resolved via a real
  // `git rev-parse --git-common-dir` / `--git-dir`, run AS THE TARGET USER
  // -- never hand-parsed from the `.git` file's `gitdir:` line here. For a
  // linked worktree, `gitCommonDir` is the MAIN repository's `.git`
  // directory (where `hooks/` and `config` really live), which differs
  // from `path.join(cwd, '.git')` -- the literal path a pre-#2353 revision
  // of this overlay denied, which does not exist at all for a linked
  // worktree (see the design doc's Overlay 2 section).
  const denyWrite = new Set(config.filesystem.denyWrite);
  denyWrite.add(path.join(gitCommonDir, 'hooks'));
  denyWrite.add(path.join(gitCommonDir, 'config'));
  // The per-worktree config override file. Harmless to deny when it does
  // not exist (no repository here has `extensions.worktreeConfig` set);
  // added defensively so a future one is covered too.
  denyWrite.add(path.join(gitDir, 'config.worktree'));
  // Only in the LINKED-worktree case is `<cwd>/.git` itself a file (a
  // `gitdir:` redirect) rather than the real git directory -- denying it
  // closes the bypass where a sandboxed command rewrites that file to
  // repoint `gitdir:` elsewhere, redirecting which hooks/config apply and
  // defeating the two denies above. For a PLAIN clone, `gitDir` already
  // equals `path.join(cwd, '.git')`, which IS the real directory
  // containing `objects`/`refs`/`index`/etc -- denying it there would
  // (ASRT denies a directory path recursively) block every legitimate
  // write under it, including ordinary `git commit`/`git add`, so this
  // branch must never fire for a plain clone.
  const cwdDotGit = path.join(cwd, '.git');
  if (gitDir !== cwdDotGit) {
    denyWrite.add(cwdDotGit);
  }

  // Overlay 3: protect this OS user's Claude Code identity and SSH
  // material. `homeDir` is resolved by the CALLER for the actual OS user
  // the wrapped command runs as -- see this module's header comment and
  // `BuildAsrtSandboxConfigOpts.homeDir`'s doc comment for why this
  // function never calls `os.homedir()` itself.
  const denyRead = new Set(config.filesystem.denyRead);
  denyRead.add(path.join(homeDir, '.claude.json'));
  denyRead.add(path.join(homeDir, '.ssh'));

  return {
    filesystem: {
      denyRead: [...denyRead],
      allowRead: config.filesystem.allowRead,
      allowWrite: config.filesystem.allowWrite,
      denyWrite: [...denyWrite],
    },
    network: {
      allowedDomains: config.network.allowedDomains,
      deniedDomains: config.network.deniedDomains,
    },
  };
}
