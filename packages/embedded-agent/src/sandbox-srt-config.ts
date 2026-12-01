/**
 * Maps a resolved {@link EmbeddedAgentSandboxConfig} to the real ASRT
 * (`@anthropic-ai/sandbox-runtime`) config type, `SandboxRuntimeConfig`, for
 * the openai-api engine's own `Bash` tool's per-command `srt` wrap (Layer 2
 * PR E). See `docs/design/embedded-agent-os-sandbox.md`'s
 * "Layer 2 PR E" section for the full rationale.
 *
 * Deliberately pure and synchronous: `context` is resolved by the CALLER
 * (`sandbox-srt-wrap.ts`, via the shared `resolveSandboxContext`), never by
 * this module itself -- same separation as the ASRT gateway's own mapper
 * (`packages/server/src/services/embedded-agent-sandbox-runtime.ts`), which
 * this module mirrors field-for-field (same two deliberate additions noted
 * below).
 */
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { applyHardeningOverlays, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import type { SandboxContext } from './sandbox-context-resolver.js';

/**
 * Builds `SandboxRuntimeConfig` from a resolved `EmbeddedAgentSandboxConfig`
 * and an already-resolved {@link SandboxContext}.
 *
 * Unlike the gateway's own `buildAsrtSandboxConfig`, this mapper explicitly
 * sets two fields that function never writes (Decision 3):
 *
 * - `filesystem.disabled: false` -- cheap to set even though nothing in
 *   this `srt`-CLI path reads a `settings.json`-sourced override the way
 *   the SDK's native settings loading does for `Options.sandbox` (D2's own
 *   leak); there is simply no re-read of any settings source after this
 *   config file is written, so the leak vector D2 closed does not exist
 *   here. Set anyway for the same clarity/hedge reasoning D2 used.
 * - `network.allowAllUnixSockets: false` -- same reasoning.
 *
 * `network.strictAllowlist` is deliberately NOT set here (unlike D2's SDK
 * mapper): this module's caller (`sandbox-srt-wrap.ts`) invokes the bare
 * `srt` CLI with no `--control-fd` and no `SandboxAskCallback` wired, which
 * PR C's gateway measured to already be fail-closed by construction for a
 * non-allowlisted domain (no callback means ASRT's own fallback is denial)
 * -- the shipping-path smoke asserts this directly instead of a unit-level
 * design measurement, per the Issue.
 *
 * `sandboxConfigScratchDirs` (Finding 3 / Overlay 4, widened by Major 2):
 * every KNOWN fixed, shared sandbox-config scratch root -- this OS user's
 * own PR E root (`resolveSrtConfigScratchDir()`, which `sandbox-srt-wrap.ts`'s
 * `prepareSrtInvocation` writes this very call's own config file under)
 * PLUS the gateway's own root when known (`SANDBOX_GATEWAY_SCRATCH_DIR`,
 * passed through the spawn env since this subprocess cannot see the
 * server's own config directly) -- resolved by the caller and passed in
 * here so every one of this OS user's own sandboxed `Bash` calls
 * deny-writes ALL of them, regardless of which consumer's own `allowWrite`
 * happens to cover a path -- closing the race where a SIBLING worker's own
 * `allowWrite` happening to cover one could overwrite another call's
 * in-flight config file before it is read. See
 * `embedded-agent-sandbox-hardening.ts`'s header comment for the full
 * mechanism and the "every known root" rationale. Always non-empty in
 * practice (this mapper's one caller always resolves at least its own
 * PR E root), but never asserted as non-empty by this function itself.
 */
export function buildSrtSandboxConfig(
  config: EmbeddedAgentSandboxConfig,
  context: SandboxContext,
  sandboxConfigScratchDirs: string[],
): SandboxRuntimeConfig {
  const hardened = applyHardeningOverlays(config, { ...context, sandboxConfigScratchDirs });

  return {
    filesystem: {
      denyRead: hardened.filesystem.denyRead,
      allowRead: hardened.filesystem.allowRead,
      allowWrite: hardened.filesystem.allowWrite,
      denyWrite: hardened.filesystem.denyWrite,
      // Explicit (Decision 3): cheap to set even though never
      // read from input either -- see this function's own doc comment.
      disabled: false,
    },
    network: {
      allowedDomains: hardened.network.allowedDomains,
      deniedDomains: hardened.network.deniedDomains,
      // Explicit, same rationale.
      allowAllUnixSockets: false,
    },
  };
}
