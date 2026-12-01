/**
 * The hardening overlays (`docs/design/embedded-agent-os-sandbox.md`'s
 * "The three hardening overlays" section -- a fourth, Overlay 4, was added
 * later, see below), extracted into one pure core so THREE consumers --
 * `packages/server/src/services/embedded-agent-sandbox-runtime.ts`'s
 * `buildAsrtSandboxConfig` (ASRT's `SandboxRuntimeConfig`, PR C's gateway
 * wrap), `packages/embedded-agent/src/sandbox-options-builder.ts` (the SDK's
 * `Options.sandbox` / `SandboxSettings`, Layer 2 PR D2), and
 * `packages/embedded-agent/src/sandbox-srt-config.ts` (PR E's `srt` wrap) --
 * apply the SAME overlay logic against their own structurally near-identical
 * output shapes, rather than each maintaining its own copy (Layer 2 PR D2,
 * #2359, D1 Measurement 3 item 5).
 *
 * **Overlay 4 (Finding 3, widened by a second CodeRabbit round -- "Major
 * 2" below): protect EVERY KNOWN fixed, shared parent directory ANY
 * consumer's own per-command/per-call sandbox config file is written
 * under -- not only the calling consumer's own root.** Without it, a
 * DIFFERENT sandboxed command belonging to the SAME OS user -- a sibling
 * worker, or a sibling `run_process` call, possibly on a DIFFERENT engine
 * or through the gateway -- whose OWN `filesystem.allowWrite` happens to
 * cover one of these shared parents (e.g. it names `os.tmpdir()` or the
 * data root) could overwrite another call's IN-FLIGHT config file before
 * it is read, substituting an attacker-controlled policy for the command
 * that file is supposed to constrain. This closes the race STRUCTURALLY
 * rather than merely making each file's name hard to guess: because every
 * anchor is a FIXED, well-known path (never the random per-call file
 * itself), and because this overlay is applied UNCONDITIONALLY like
 * Overlays 1-3, EVERY caller's own sandboxed commands deny-write ALL the
 * known roots regardless of that caller's own `allowWrite` settings --
 * which is what actually matters here: a fixed, well-known directory name
 * is what lets every OTHER caller's own policy also know to deny it in
 * advance; a random per-call path could never be baked into a sibling's
 * policy ahead of time.
 *
 * **Why "every known root", not just "this caller's own root".** The
 * first version of this overlay only protected the CALLING consumer's own
 * scratch directory, which left a gap: D2's `Options.sandbox` (the
 * claude-sdk engine) did not protect PR E's or the gateway's own roots
 * from a SAME-uid sibling worker running a different engine, and
 * symmetrically PR E's wrap did not protect the gateway's root, nor did
 * the gateway's wrap protect PR E's root. Every consumer on the SAME OS
 * user shares the SAME filesystem, so every consumer must deny-write
 * every OTHER consumer's known root too, not only its own. `[]` means
 * this caller has no additional roots to protect beyond what it resolves
 * itself (D2's SDK mapper has no file-backed config of its OWN to write,
 * but still denies the roots of PR E and the gateway, which share its OS
 * user).
 *
 * No `fs`, no `child_process`, no Bun process APIs, and -- same reason, same
 * convention as the sibling `embedded-agent-sandbox-settings.ts` module --
 * no `node:path` import either: every path this module needs is resolved by
 * the CALLER and passed in via {@link SandboxHardeningContext} as an
 * ABSOLUTE POSIX path, and this module joins a trailing segment onto one via
 * the local {@link joinAbsolute} helper rather than `node:path`'s `join`,
 * since this package is bundled for the browser client too (`node:path` is
 * externalized there, which `vite build` warns on and would throw on if the
 * code path ever actually ran in that bundle).
 *
 * The overlays are applied UNCONDITIONALLY, after the pass-through of
 * `config`'s own fields, so a permissive `allow*` entry in the resolved
 * policy can never undo them: this function only ever ADDS to
 * `denyRead`/`denyWrite` via a `Set`, and never reads `allowRead`/`allowWrite`
 * at all.
 */
import type { EmbeddedAgentSandboxConfig } from './embedded-agent-sandbox-settings.js';

/**
 * Joins a single trailing segment (no slashes of its own, no `./` forms --
 * every caller of this helper passes a literal like `'hooks'` or
 * `'.claude.json'`) onto an absolute POSIX directory. Mirrors the sibling
 * module's `joinUnderAnchor` trailing-slash handling.
 */
function joinAbsolute(dir: string, segment: string): string {
  const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  return `${base}/${segment}`;
}

/**
 * Paths the caller has already resolved for the two directory-anchored
 * overlays (2 and 3). `null` means "nothing to protect for this anchor" --
 * never a reason to throw -- and each of the three anchors below is gated
 * independently, since a future caller is not guaranteed to resolve them
 * together even though today's two callers happen to resolve
 * `gitCommonDir`/`gitDir` as a pair.
 */
export interface SandboxHardeningContext {
  /** Overlay 3's anchor (identity/SSH material). Required -- every caller has a home directory. */
  homeDir: string;
  /**
   * Overlay 2's git-common-dir anchor (`hooks`/`config`, the main
   * repository's shared git directory for a linked worktree). `null` when
   * the command's `cwd` is not inside any git working tree at all.
   */
  gitCommonDir: string | null;
  /**
   * Overlay 2's own git-dir anchor (`config.worktree`, the per-worktree
   * override file). `null` under the same condition as `gitCommonDir`.
   */
  gitDir: string | null;
  /**
   * Overlay 2's linked-worktree `gitdir:` redirect file (the literal
   * `<cwd>/.git`), present ONLY when `cwd`'s own git directory differs from
   * `path.join(cwd, '.git')` -- i.e. a linked worktree. `null` for a plain
   * clone (where denying this path would also deny the real `objects`/
   * `refs`/`index` directory) and for a `cwd` that is not a git repository
   * at all.
   */
  gitRedirectFile: string | null;
  /**
   * Overlay 4's anchors: every KNOWN fixed, well-known parent directory
   * any consumer (this caller's own, AND every sibling consumer sharing
   * the same OS user) writes its per-command/per-call sandbox config
   * file(s) under -- NEVER a random per-call file or subdirectory itself
   * (see this module's header comment for why every anchor must be
   * fixed). `[]` means there are no known roots to protect (unreachable
   * in practice today -- every real consumer has at least one sibling
   * root to protect -- but kept as a plain array, not a nullable field,
   * so an empty list is a normal value rather than a special case).
   */
  sandboxConfigScratchDirs: string[];
}

/**
 * Applies the hardening overlays to a resolved
 * {@link EmbeddedAgentSandboxConfig}, returning the full config (not a
 * mapped shape) with only `filesystem.denyRead`/`denyWrite` touched.
 * `filesystem.allowRead`/`allowWrite`, `network` and `bashRules` pass
 * through UNCHANGED -- in particular, Overlay 1 (never set the socket-wide
 * allow) is absence-by-construction here: this function never writes
 * `network` at all, so each caller's own mapping to its final output shape
 * must likewise never introduce `network.allowAllUnixSockets`.
 */
export function applyHardeningOverlays(
  config: EmbeddedAgentSandboxConfig,
  ctx: SandboxHardeningContext,
): EmbeddedAgentSandboxConfig {
  const { homeDir, gitCommonDir, gitDir, gitRedirectFile, sandboxConfigScratchDirs } = ctx;

  const denyWrite = new Set(config.filesystem.denyWrite);
  // Overlay 2: protect this worktree's shared git metadata. Gated
  // independently of `gitDir` -- a future caller is not guaranteed to
  // resolve the two together, even though today's callers do.
  if (gitCommonDir !== null) {
    denyWrite.add(joinAbsolute(gitCommonDir, 'hooks'));
    denyWrite.add(joinAbsolute(gitCommonDir, 'config'));
  }
  if (gitDir !== null) {
    denyWrite.add(joinAbsolute(gitDir, 'config.worktree'));
  }
  if (gitRedirectFile !== null) {
    denyWrite.add(gitRedirectFile);
  }

  // Overlay 4: protect EVERY known fixed, shared sandbox-config scratch
  // directory (see this module's header comment) -- unconditionally, so
  // a sibling consumer's own permissive `allowWrite` can never undo it.
  for (const scratchDir of sandboxConfigScratchDirs) {
    denyWrite.add(scratchDir);
  }

  // Overlay 3: protect this OS user's Claude Code identity and SSH material.
  const denyRead = new Set(config.filesystem.denyRead);
  denyRead.add(joinAbsolute(homeDir, '.claude.json'));
  denyRead.add(joinAbsolute(homeDir, '.ssh'));

  return {
    ...config,
    filesystem: {
      denyRead: [...denyRead],
      allowRead: config.filesystem.allowRead,
      allowWrite: config.filesystem.allowWrite,
      denyWrite: [...denyWrite],
    },
  };
}
