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
 */
import * as path from 'node:path';
import { homedir } from 'node:os';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

export interface BuildAsrtSandboxConfigOpts {
  /** The command's own working directory (Overlay 2's anchor). */
  cwd: string;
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
  const { cwd } = opts;

  // Overlay 2: protect this worktree's git metadata. Absolute paths,
  // computed from the COMMAND's own cwd (never the server process's own
  // cwd) -- see the design doc's Overlay 2 rationale for why this matters.
  const denyWrite = new Set(config.filesystem.denyWrite);
  denyWrite.add(path.join(cwd, '.git', 'hooks'));
  denyWrite.add(path.join(cwd, '.git', 'config'));

  // Overlay 3: protect this OS user's Claude Code identity and SSH
  // material. `homedir()` is the GATEWAY process's own home -- for the
  // elevated branch, that is the target OS user's home, because `srt`
  // itself runs as that user.
  const denyRead = new Set(config.filesystem.denyRead);
  denyRead.add(path.join(homedir(), '.claude.json'));
  denyRead.add(path.join(homedir(), '.ssh'));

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
