/**
 * Builds the SDK's own `Options.sandbox` (`SandboxSettings`) from a
 * server-resolved {@link EmbeddedAgentSandboxConfig}, for the claude-sdk
 * engine's own `Bash` tool (Layer 2 PR D2, #2359). See
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR D2" section for
 * the measurement this implements.
 *
 * Unlike the gateway's own mapper
 * (`packages/server/src/services/embedded-agent-sandbox-runtime.ts`), this
 * module resolves `homeDir` and the git common/worktree directories ITSELF
 * -- the subprocess already runs as the correct target OS user for its
 * whole life (no cross-process elevation needed here; see
 * `sdk-engine.ts`'s `spawnClaudeCodeProcess` doc comment and D1
 * Measurement 3 items 1-2), so a local `os.homedir()` / `git rev-parse` is
 * already correct, with none of the "resolved by the wrong process" bug
 * the gateway's own Overlay 3 had to fix.
 *
 * The context-resolution logic itself (home directory, git common/worktree
 * directories, the `gitdir:` redirect file, the fail-closed "not a git
 * repository" rule) now lives in the shared `sandbox-context-resolver.ts`
 * (Decision 1), so this module and Layer 2 PR E's `srt` wrap
 * apply the SAME resolution rather than maintaining two copies. This
 * module's own `SandboxGitResolutionError` export is re-exported from that
 * module for backward compatibility with existing importers (this file's
 * own sibling test).
 */
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { applyHardeningOverlays, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';
import {
  resolveSandboxContext,
  SandboxGitResolutionError,
  type SandboxContextResolverDeps,
} from './sandbox-context-resolver.js';
import { resolveSrtConfigScratchDir } from './sandbox-srt-wrap.js';

export { SandboxGitResolutionError };

/**
 * DI seams for tests. `env` (Major 2) defaults to `process.env` -- this
 * module imports `resolveSrtConfigScratchDir` directly from PR E's own
 * `sandbox-srt-wrap.ts` (same package, no cross-package boundary) for ITS
 * OWN known root, but the GATEWAY's root (`resolveSandboxConfigScratchDir()`
 * in `packages/server/src/lib/sandbox-config-file.ts`) depends on
 * server-side config this subprocess cannot see directly, so it is passed
 * through the spawn env instead (`SANDBOX_GATEWAY_SCRATCH_DIR`,
 * set by `EmbeddedAgentWorkerService.activate` for BOTH engines
 * unconditionally -- see that service's own doc comment).
 */
export type BuildSandboxOptionsDeps = SandboxContextResolverDeps & { env?: NodeJS.ProcessEnv };

/**
 * Maps a resolved {@link EmbeddedAgentSandboxConfig} to the SDK's
 * `Options.sandbox` shape, or returns `undefined` when `config` is `null`
 * (unresolved server-side) OR `config.enabled` is `false` (Layer 2 PR F3a,
 * #2371: the server now sends the full config whenever resolution
 * succeeded, REGARDLESS of `enabled` -- see
 * `embedded-agent-worker-service.ts`'s `wireSandboxConfig` comment, and
 * this function's own sibling `buildSrtSandboxWrapContext`'s identical
 * two-part check) -- `Options.sandbox` must then be OMITTED entirely by
 * the caller, never set to an explicit `undefined` key.
 *
 * Always sets `enabled: true`, `failIfUnavailable: true`,
 * `allowUnsandboxedCommands: false` explicitly and unconditionally,
 * regardless of `config`'s own fields (which do not even carry these three
 * -- see `EmbeddedAgentSandboxConfig`'s doc comment): D1 Measurement 1 found
 * `failIfUnavailable` already defaults fail-closed when omitted from
 * `Options.sandbox` specifically, but set explicitly anyway for clarity and
 * as a hedge against a future SDK default change; `allowUnsandboxedCommands`
 * defaults to PERMITTING a model-requested `dangerouslyDisableSandbox`
 * escape when omitted, so the explicit `false` here is load-bearing.
 *
 * **Also always sets `network.allowAllUnixSockets: false`,
 * `network.allowLocalBinding: false`, and `filesystem.disabled: false`
 * explicitly (Orchestrator directive, #2364).** "Not writing a key" and
 * "explicitly writing `false`" are NOT the same thing under this engine's
 * `settingSources: ['user', 'local']`: the SDK's own native settings
 * loading can set any of these three from a `user`-scope (or, for
 * `allowLocalBinding`, `local`-scope too -- the vendored `sdk.d.ts` states
 * no scope restriction for it) `settings.json`'s `sandbox.*` block, same
 * mechanism D1 measured for other fields, and leaving the key absent from
 * THIS object gives that settings-sourced value nothing to be overridden
 * by. `filesystem.disabled` is the most severe of the three if left
 * unset -- the vendored `sdk.d.ts` documents it as reachable from `user`
 * settings specifically, and as `true` it "skip[s] filesystem isolation
 * entirely" (network/seccomp stay on, but every `denyRead`/`denyWrite` this
 * function computes would be silently dropped). Measured (zero-cost stub
 * harness, `probe-sdk-sandbox-settings-interaction.ts --d2`): a user
 * settings override of each of the three reaches the live sandbox when
 * `Options.sandbox` leaves the key unset (the leak), and is contained when
 * this function's explicit `false` is present (the fix) -- see
 * `docs/design/embedded-agent-os-sandbox.md`'s "Layer 2 PR D2" section for
 * both readings.
 *
 * **Also always sets `network.strictAllowlist: true` (Orchestrator
 * directive, #2364) -- a DIFFERENT mechanism than the three above.** The
 * three above close a LEAK (a settings-sourced override reaching the live
 * sandbox when our own key is absent); `strictAllowlist` is what makes
 * `allowedDomains` itself FUNCTION as a restriction AT ALL, regardless of
 * any override. Measured directly (zero-cost stub harness, same `--d2`
 * domain negative control cited above): with `strictAllowlist` unset, a
 * domain excluded from `allowedDomains` was STILL reachable -- `allowedDomains`
 * imposed no restriction whatsoever, not merely a widenable one. `--m1`'s
 * own hand-built `Options.sandbox` literal (`sandboxBlock()`) had always
 * set this field, so its OWN domain-restriction measurements were never
 * affected -- the gap was specific to this function never carrying it
 * through to the live sandbox. In the interactive TUI, a connection
 * attempt to a non-allowlisted domain is normally routed to a permission
 * PROMPT ("ask the human"); this engine's `permissionMode:
 * 'bypassPermissions'` auto-approves every such prompt, which is what
 * turned "ask" into "silently allow" for Bash-originated network calls --
 * the opposite of the headless default this field restores (separately
 * confirmed: a real, non-interactive `claude -p` session was measured
 * refusing an out-of-allowlist domain outright, RC 56 -- deny-by-default
 * is the correct headless behavior, matching what the TUI's own
 * permission model intends when nobody is present to answer the prompt).
 * Scope, confirmed by probe (not merely reasoned): this change is Bash-
 * subprocess-only -- the embedded agent's own Anthropic API traffic and
 * its MCP traffic both happen in the parent SDK process, outside the
 * sandboxed Bash tool entirely, and were measured unaffected by this field
 * (a scripted turn still completes normally, reaching the stub Anthropic
 * API, in the SAME session where a Bash-originated non-allowlisted domain
 * is denied).
 *
 * **The remaining boolean fields `SandboxSettingsSchema` declares --
 * `autoAllowBashIfSandboxed`, `network.allowManagedDomainsOnly`, and
 * `filesystem.allowManagedReadPathsOnly` -- are deliberately left unset,
 * each for a reason read from the vendored `sdk.d.ts`'s own prose, not
 * assumed:**
 * - `autoAllowBashIfSandboxed` governs whether a sandboxed Bash command
 *   still shows a PERMISSION PROMPT -- this engine's `permissionMode:
 *   'bypassPermissions'` (`buildOptions()`, sdk-engine.ts) already
 *   suppresses every tool's permission prompt unconditionally, so this
 *   field has no OS-level filesystem/network effect to widen regardless of
 *   its value.
 * - `network.allowManagedDomainsOnly` and `filesystem.allowManagedReadPathsOnly`
 *   both narrow (restrict to a managed-settings-declared list), never
 *   widen, AND both are documented as taking effect only "when true (and
 *   set in managed settings)" -- a scope this engine's fixed
 *   `settingSources: ['user', 'local']` never includes (confirmed by
 *   reading `buildOptions()`'s literal array, not merely assumed), so
 *   neither field is reachable by anything this engine's own settings
 *   loading would ever read.
 */
export async function buildSandboxOptions(
  config: EmbeddedAgentSandboxConfig | null,
  cwd: string,
  deps: BuildSandboxOptionsDeps = {},
): Promise<SandboxSettings | undefined> {
  if (config === null || !config.enabled) return undefined;

  const context = await resolveSandboxContext(cwd, deps);

  // Overlay 4 (Finding 3, widened by Major 2): this engine's OWN
  // `Options.sandbox` is handed to the SDK in-process and is never written
  // to a shared file on disk at all, so there is nothing of ITS OWN for
  // this overlay to protect -- but this subprocess shares its OS user's
  // filesystem with PR E's openai-api engine and the gateway, BOTH of
  // which DO write a shared, fixed config-scratch root a sibling worker's
  // own permissive `allowWrite` could otherwise race. Every KNOWN root is
  // therefore deny-written unconditionally, regardless of this engine's
  // own lack of a file-backed config -- see
  // `embedded-agent-sandbox-hardening.ts`'s own header comment for why
  // "every known root", not just "this caller's own root".
  const env = deps.env ?? process.env;
  const gatewayScratchDir = env.SANDBOX_GATEWAY_SCRATCH_DIR?.trim();
  const sandboxConfigScratchDirs = [
    resolveSrtConfigScratchDir(),
    ...(gatewayScratchDir ? [gatewayScratchDir] : []),
  ];
  const hardened = applyHardeningOverlays(config, { ...context, sandboxConfigScratchDirs });

  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      denyRead: hardened.filesystem.denyRead,
      allowRead: hardened.filesystem.allowRead,
      allowWrite: hardened.filesystem.allowWrite,
      denyWrite: hardened.filesystem.denyWrite,
      // Closes a settings-sourced widen (see this function's own doc
      // comment): `true` here "skip[s] filesystem isolation entirely".
      disabled: false,
    },
    network: {
      allowedDomains: hardened.network.allowedDomains,
      deniedDomains: hardened.network.deniedDomains,
      // Both close a settings-sourced widen (see this function's own doc
      // comment) -- neither is narrowed by our own config, so both are
      // explicit regardless of `config`'s own fields.
      allowAllUnixSockets: false,
      allowLocalBinding: false,
      // Set unconditionally (Orchestrator directive, #2364): without this,
      // `allowedDomains` above is NOT a restrictive allowlist at all --
      // every domain is reachable from the sandboxed Bash tool regardless
      // of `allowedDomains`'s own contents. Measured directly (zero-cost
      // stub harness, `probe-sdk-sandbox-settings-interaction.ts --d2`'s
      // domain negative control): a domain excluded from `allowedDomains`
      // was STILL reachable with this field unset, and correctly denied
      // once it was set (`--m1`'s own hand-built `Options.sandbox`
      // literal, `sandboxBlock()`, already relied on this -- this function
      // had simply never carried it through). In the interactive TUI, an
      // out-of-allowlist domain is normally routed to a permission
      // PROMPT; this engine's `permissionMode: 'bypassPermissions'`
      // (`buildOptions()`, sdk-engine.ts) auto-approves every such prompt
      // with nobody to ask, which silently turned "ask" into "allow" for
      // Bash-originated network calls -- the opposite of the headless
      // default this field restores (a real, non-interactive `claude -p`
      // session was separately measured refusing an out-of-allowlist
      // domain outright, confirming deny-by-default is the correct
      // headless behavior, not an escalation beyond what the TUI's own
      // permission model intends).
      strictAllowlist: true,
    },
  };
}
