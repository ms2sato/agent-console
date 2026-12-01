/**
 * Maps a resolved {@link EmbeddedAgentSandboxConfig} to the real ASRT
 * (`@anthropic-ai/sandbox-runtime`) config type, `SandboxRuntimeConfig`.
 * See `docs/design/embedded-agent-os-sandbox.md`'s "Mapping table" and "The
 * three hardening overlays" sections for the full rationale -- this module
 * is a direct implementation of those sections, not a re-derivation.
 *
 * The three hardening overlays themselves (Layer 2 PR D2, #2359) now
 * live in the shared, pure `applyHardeningOverlays` core
 * (`packages/shared/src/utils/embedded-agent-sandbox-hardening.ts`), so this
 * module and the SDK's own mapper
 * (`packages/embedded-agent/src/sandbox-options-builder.ts`) apply the SAME
 * overlay logic rather than maintaining two copies. This module's own job is
 * now just a PURE PASS-THROUGH into the shared core, then mapping the
 * result onto ASRT's own `SandboxRuntimeConfig` shape (which, unlike
 * `EmbeddedAgentSandboxConfig`, has no `bashRules` field).
 *
 * This module no longer computes `gitRedirectFile` itself -- a CodeRabbit
 * MAJOR finding (confirmed applicable to this already-merged module) found
 * the earlier `gitRedirectFile = gitDir !== path.join(cwd, '.git') ?
 * path.join(cwd, '.git') : null` derivation anchored the redirect-file deny
 * on the CALLER-SUPPLIED `cwd`, not on the worktree's actual top level. For
 * `run_process`, `cwd` can be ANY subdirectory of a linked worktree (the
 * caller chooses it per call), so a `cwd` below the worktree root produced
 * a `gitRedirectFile` naming a path that does not exist (`<cwd>/.git`),
 * leaving the REAL redirect file (`<worktree-root>/.git`) completely
 * unprotected -- a sandboxed command with write access under the worktree
 * could rewrite it to repoint `gitdir:` at an attacker-controlled
 * directory, defeating the hooks/config denial entirely. The caller
 * (`caller-command-execution.ts`'s `resolveSandboxGitDirs`) now resolves
 * the real top level via `git rev-parse --show-toplevel` and computes
 * `gitRedirectFile` from THAT, passing the already-correct value in here --
 * this module just forwards it to the shared core, same as
 * `gitCommonDir`/`gitDir` already were.
 *
 * This module is DELIBERATELY PURE and synchronous: every path it needs
 * (the target user's home directory, the git common/worktree directories,
 * the redirect file) is resolved by the CALLER (`caller-command-execution.ts`'s
 * `spawnCallerCommand`) and passed in via {@link BuildAsrtSandboxConfigOpts}.
 * Earlier revisions called `os.homedir()` directly here, which is the
 * GATEWAY (server) process's own home -- never the target OS user's --
 * on the elevated branch; see the design doc's Overlay 3 section for the
 * corrected rationale.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { applyHardeningOverlays, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

export interface BuildAsrtSandboxConfigOpts {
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
  /**
   * The linked-worktree `gitdir:` redirect file (`<worktree-root>/.git`),
   * resolved by the caller from the REAL worktree top level (`git
   * rev-parse --show-toplevel`), NEVER from `cwd` directly -- see this
   * file's header comment for the bug this anchor correction fixes. `null`
   * for a plain clone (the real `objects`/`refs`/`index` directory must
   * never be denied) and for a `cwd` outside any git working tree.
   */
  gitRedirectFile: string | null;
  /**
   * Overlay 4's anchors (Finding 3, widened by a second CodeRabbit round
   * -- "Major 2"): every KNOWN fixed, shared sandbox-config scratch root
   * -- this gateway's OWN root (`resolveSandboxConfigScratchDir()`,
   * `lib/sandbox-config-file.ts`, which every `spawnCallerCommand` call
   * writes its own per-command sandbox config file under) PLUS PR E's own
   * root for the TARGET OS user (`resolveSrtConfigScratchDirForUid()`,
   * below), resolved by the caller and passed in here so this gateway's
   * own sandboxed commands deny-write BOTH, regardless of which consumer
   * on that OS user's filesystem owns which root. See
   * `embedded-agent-sandbox-hardening.ts`'s header comment for the "every
   * known root" rationale. Always non-empty in practice (this gateway
   * always has at least its own root to protect whenever it reaches this
   * mapper at all), but never asserted as non-empty by this function
   * itself.
   */
  sandboxConfigScratchDirs: string[];
}

/**
 * **Cross-package duplication of PR E's `resolveSrtConfigScratchDir()`
 * (`packages/embedded-agent/src/sandbox-srt-wrap.ts`), parameterized by
 * `uid` instead of reading `process.getuid()` directly.** `packages/server`
 * cannot import from `packages/embedded-agent` (same cross-package
 * boundary `sandbox-context-resolver.ts`'s header comment documents for
 * its own similar duplication), and this gateway may run under elevation
 * as a DIFFERENT uid than its own process -- the TARGET OS user's uid,
 * already resolved by the caller (`caller-command-execution.ts`'s
 * `resolveSandboxIdentity`) from the SAME `lookupOsUserFn` call that
 * resolves `homeDir`, never re-derived here. Keep this formula identical
 * to PR E's own -- a drift-prevention test in `packages/integration`
 * imports BOTH real functions for the same uid and asserts byte-identical
 * output.
 */
export function resolveSrtConfigScratchDirForUid(uid: number): string {
  return path.join(os.tmpdir(), `agent-console-srt-configs-${uid}`);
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
  const { homeDir, gitCommonDir, gitDir, gitRedirectFile, sandboxConfigScratchDirs } = opts;

  // `gitCommonDir`, `gitDir` and `gitRedirectFile` are all ABSOLUTE paths
  // the caller resolved via real `git rev-parse` calls, run AS THE TARGET
  // USER -- never hand-parsed, and never derived from `cwd` directly inside
  // this module (see this file's header comment for the anchor-correction
  // bug this module used to have). `homeDir` is likewise resolved by the
  // CALLER for the actual OS user the wrapped command runs as -- see
  // `BuildAsrtSandboxConfigOpts.homeDir`'s doc comment for why this function
  // never calls `os.homedir()` itself. `sandboxConfigScratchDirs` (Overlay
  // 4, Finding 3, widened by Major 2) is likewise resolved by the caller
  // (this gateway's own root plus PR E's root for the target uid). This
  // function is now a pure pass-through of all five into the shared
  // hardening core.
  const hardened = applyHardeningOverlays(config, {
    homeDir,
    gitCommonDir,
    gitDir,
    gitRedirectFile,
    sandboxConfigScratchDirs,
  });

  return {
    filesystem: {
      denyRead: hardened.filesystem.denyRead,
      allowRead: hardened.filesystem.allowRead,
      allowWrite: hardened.filesystem.allowWrite,
      denyWrite: hardened.filesystem.denyWrite,
    },
    network: {
      allowedDomains: hardened.network.allowedDomains,
      deniedDomains: hardened.network.deniedDomains,
    },
  };
}
