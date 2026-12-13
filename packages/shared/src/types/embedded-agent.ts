/**
 * Embedded agent definitions and the stdio protocol between the server and the
 * embedded-agent subprocess.
 *
 * An `EmbeddedAgentDefinition` configures an agent that owns its LLM loop
 * (OpenAI-compatible provider + model), distinct from an `AgentDefinition`
 * which describes how to launch a terminal program. The two registries are
 * deliberately separate: their configuration shapes are disjoint and their id
 * namespaces must not be confused.
 *
 * See docs/design/embedded-agent-worker.md Part II for the normative spec.
 */

import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

import type { EmbeddedAgentSandboxConfig } from '../utils/embedded-agent-sandbox-settings.js';
import type { PtyNotificationKind } from './system-events.js';
import type { ExitReason } from './worker.js';

/**
 * The two engines an embedded-agent definition can run on
 * (docs/design/embedded-agent-sdk-engine.md §3.1). Previously repeated as
 * the ad-hoc literal union `'openai-api' | 'claude-sdk'` at each consumption
 * site (`EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES`'s `Record` key,
 * `fatalLeavesHarnessAlive`'s parameter, etc.) -- named here as the single
 * writer so a future third engine is added in one place. Existing repeated
 * literals are left as-is (this alias is additive, not a forced migration).
 */
export type EmbeddedAgentEngine = 'openai-api' | 'claude-sdk';

/**
 * Builtin subprocess-local tool names, as a hand-written union type.
 *
 * This type intentionally has NO import from schemas/embedded-agent.ts:
 * packages/shared/src/types must never import packages/shared/src/schemas
 * (`.dependency-cruiser.cjs`'s `shared-no-types-import-schemas` rule forbids
 * the edge, and treats a type-only import exactly the same as a value
 * import -- verified directly: adding a throwaway `import type` from
 * schemas/embedded-agent.ts here trips the same depcruise error a value
 * import would).
 *
 * The RUNTIME source of truth -- `EMBEDDED_AGENT_TOOL_NAMES` (the SINGLE
 * WRITER of the tool-name literals) and `DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS`
 * -- lives in schemas/embedded-agent.ts instead, so `API_SCHEMA_VERSION`'s
 * content hash (over packages/shared/src/schemas/*.ts) tracks the wire
 * vocabulary; a constant living here would be invisible to that hash even
 * though it widens what the wire schema accepts. This type is pinned
 * bidirectionally against that schema's picklist -- see the pin in
 * schemas/embedded-agent.ts for what happens if the two literal lists drift.
 *
 * `Bash`'s implementation ships in FF-1b (packages/embedded-agent/src/tools/bash.ts);
 * `Write`/`Edit`'s implementations ship in FF-1c
 * (packages/embedded-agent/src/tools/write.ts, edit.ts). All three stay OFF by
 * default — see DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS in schemas/embedded-agent.ts.
 *
 * `TodoWrite` is a planning/task-list tool: it lets the agent
 * publish a live task list to the user rather than acting on the filesystem
 * or a shell, so it stays ON by default alongside the read-only set. On
 * `claude-sdk` it is measured absent from the resolved CLI's native tool
 * catalog, so it is served by an in-process SDK MCP server
 * instead (mirroring `Compact`'s own MCP-served shape) -- see
 * `SDK_TODO_WRITE_TOOL_NAME` below; on `openai-api` it is implemented in
 * packages/embedded-agent/src/tools/todo-write.ts.
 *
 * `Task` (epic #1636 Phase 5 decision 3) is the SDK's own
 * subagent-delegation tool (the vendored `sdk.d.ts` also calls it "the Agent
 * tool"; the runtime delegation call is emitted as `"Agent"` while
 * `Options.tools`/`system:init` honour the literal `"Task"` -- two literals
 * for one tool). SDK-only: gated per-engine via
 * `EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES` (`claude-sdk`:
 * `capable: true`; `openai-api`: `capable: false`, no subagent runtime). See
 * docs/design/embedded-agent-sdk-engine.md §4.5.
 */
export type EmbeddedAgentToolName =
  | 'Read'
  | 'Glob'
  | 'Grep'
  | 'Bash'
  | 'Write'
  | 'Edit'
  | 'TodoWrite'
  | 'Task';

/**
 * The `TodoWrite` tool's model-visible, namespaced name on the `claude-sdk`
 * engine, where it is served by an in-process SDK MCP server (mirroring
 * `Compact`'s `mcp__console__Compact`) rather than being the SDK's own
 * native builtin (measured absent from the resolved CLI's tool catalog).
 * `TodoPanel` (packages/client) accepts a `tool-call` entry
 * named either the plain `'TodoWrite'` (openai-api / a future native SDK
 * tool) or this namespaced name.
 *
 * Deliberately NOT in schemas/embedded-agent.ts beside
 * `EMBEDDED_AGENT_TOOL_NAMES`: this constant does not widen what the wire
 * schema accepts (tool names inside `tool-call` events are plain,
 * unvalidated strings), so it must not participate in API_SCHEMA_VERSION's
 * content hash over packages/shared/src/schemas/*.ts.
 */
export const SDK_TODO_WRITE_TOOL_NAME = 'mcp__console__TodoWrite';

/**
 * Wire-shape for one tool call inside a restored assistant message.
 * Structurally identical to embedded-agent's own internal `ToolCall`
 * (packages/embedded-agent/src/providers/types.ts) -- duplicated here
 * because the wire-protocol type boundary (shared) must not depend on a
 * provider-internal package (embedded-agent depends on shared, never the
 * reverse).
 */
export interface EmbeddedAgentRestoredToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/**
 * Wire-shape for one message attachment: an absolute path the subprocess may
 * read (confined to `attachmentRoots`) plus its MIME type. The subprocess
 * decides per-attachment whether to build an image content block for it
 * (image/* under EMBEDDED_AGENT_IMAGE_MIME_TYPES) or leave it path-only
 * (unchanged for every other type).
 */
export interface EmbeddedAgentAttachment {
  path: string;
  mimeType: string;
}

/**
 * Wire-shape for the `init` command's `restoredConversation` field
 * (Transcript Restore, #1123). Structurally identical to embedded-agent's
 * internal `ChatMessage` union -- see EmbeddedAgentRestoredToolCall doc.
 *
 * The `user` variant's `content` stays a plain `string` -- it is NOT widened
 * to carry resolved image content parts. `attachments` is only a reference
 * the subprocess uses to decide, at restore time, whether to re-resolve the
 * file into real content; this wire type carries just the reference, never
 * the resolved shape.
 */
export type EmbeddedAgentRestoredMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; attachments?: EmbeddedAgentAttachment[] }
  | { role: 'assistant'; content: string; tool_calls?: EmbeddedAgentRestoredToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/**
 * Ratio of `contextWindowTokens` at which the `openai-api` engine compacts
 * automatically, when a definition leaves `compaction.threshold` unset.
 *
 * The 15% of the window this leaves unused is not slack for its own sake: the
 * distillation is itself a provider request made against the still-uncompacted
 * conversation, so it needs room to run. A threshold at 1.0 would make the
 * request that is supposed to relieve the pressure the one that overflows.
 *
 * Lives in shared because two independent consumers read it: the loop (the
 * fire decision) and the client (the usage bar's colour bands escalate
 * against the same number the engine acts on).
 */
export const DEFAULT_COMPACTION_THRESHOLD = 0.85;

/**
 * What running workers have observed about the definition's declared context
 * window (docs/design/embedded-agent-worker.md, "Window-declaration drift on
 * the definition"). A server-side, in-memory register fed from worker events;
 * at most ONE latest observation per kind, and the two kinds are never merged
 * into one "real window" number -- a provider-stated limit is THEIR number, an
 * apparent clamp is OUR inference.
 *
 * Deliberately carries no `workerId` / `sessionId`: the register is keyed by
 * definition, and serving another user's session or worker id on a
 * server-wide definition would disclose a session the viewer may not see.
 */
export interface EmbeddedAgentWindowObservations {
  /** The provider's own stated limit, taken from a rejection a compaction was forced by. */
  providerStated?: { tokens: number; observedAt: string };
  /** A usage reading that looks clamped by a lenient provider; carries no number. */
  apparentClamp?: { observedAt: string };
}

/**
 * Fields shared by both engine arms of {@link EmbeddedAgentDefinition}. See
 * docs/design/embedded-agent-sdk-engine.md §3.1 "Engine selection: a
 * structural discriminant, never inference" — the discriminant lives on the
 * definition, and each arm's `provider` shape is intentionally different
 * (the `claude-sdk` arm carries no `baseUrl`/`apiKeyRef`: §3.2 "no provider
 * secret crosses the server at all" in that engine).
 */
interface EmbeddedAgentDefinitionBase {
  id: string;                 // uuid
  name: string;               // display name, e.g. "Ollama qwen3:32b"
  description?: string;
  systemPrompt?: string;      // prepended to every conversation
  maxToolIterations?: number; // per user turn; default 25
  // undefined = default read-only set (Read/Glob/Grep), [] = all builtin tools off, explicit array = exact set
  enabledTools?: EmbeddedAgentToolName[];
  // opt-in explicit instruction-file list, each entry resolved relative to the
  // session's locationPath via resolveConfinedPath before being read into the
  // system prompt — see docs/design/embedded-agent-worker.md "AGENTS.md loader"
  instructions?: string[];
  contextWindowTokens?: number;  // Compaction; operator-declared model context window, denominator for the usage ratio
  compaction?: { threshold?: number }; // Compaction; the openai-api engine's auto-fire ratio, default DEFAULT_COMPACTION_THRESHOLD
  /**
   * Window-declaration drift observed by running workers; absent when none has
   * been observed since the process started or since `contextWindowTokens` was
   * last PATCHed. Composed onto the served definition server-side and never
   * persisted -- crossing the wire needs the matching entry on
   * `EmbeddedAgentDefinitionSchema` (a `strictObject`).
   */
  windowObservations?: EmbeddedAgentWindowObservations;
  isBuiltIn: boolean;          // mirrors AgentDefinition.isBuiltIn (schemas/agent.ts); true only for the claude-sdk builtin (Phase 1) -- see services/embedded-agents/claude-sdk-builtin.ts
  createdBy: string;          // users.id of the creator (same UUID space as session.createdBy)
  createdAt: string;
  updatedAt: string;
}

/**
 * Definition of an agent that owns its own LLM loop. Discriminated on
 * `engine` (docs/design/embedded-agent-sdk-engine.md §3.1): `openai-api` is
 * the existing OpenAI-compatible custom loop (`agent-loop.ts` +
 * `providers/` + `tools/` + `mcp.ts`); `claude-sdk` hosts a Claude Agent SDK
 * session in the same subprocess harness. User-facing creation via the REST
 * route always produces an `openai-api` definition (hardcoded server-side,
 * `EmbeddedAgentManager.createEmbeddedAgent`) -- the `claude-sdk` engine is
 * registered as a builtin only in Phase 1, never user-created.
 */
export type EmbeddedAgentDefinition =
  | (EmbeddedAgentDefinitionBase & {
      engine: 'openai-api';
      provider: {
        baseUrl: string;       // OpenAI-compatible root, e.g. "http://localhost:11434/v1"
        model: string;         // model id passed in the chat.completions request
        apiKeyRef?: string;    // name of a key in the server-side key store; absent = no auth (local LLMs)
        /**
         * Per-provider capability flag, operator-declared (not inferred):
         * whether this provider can see image content parts. Default
         * false/absent means the provider cannot see images -- gates whether
         * the subprocess builds `image_url` content parts for this
         * definition's turns.
         */
        supportsImages?: boolean;
      };
    })
  | (EmbeddedAgentDefinitionBase & {
      engine: 'claude-sdk';
      // No baseUrl, no apiKeyRef -- the SDK subprocess runs as the executing
      // OS user and uses that user's own claude authentication; no provider
      // secret ever crosses the server (§3.2).
      provider: { model: string };
    });

/**
 * Fields shared by both engine arms of the `init` command. Mirrors
 * {@link EmbeddedAgentDefinition}'s base/engine-arm split -- see
 * docs/design/embedded-agent-sdk-engine.md §3.1.
 */
type EmbeddedAgentInitCommandBase = {
  v: 1;
  type: 'init';
  mcp: { baseUrl: string; token: string };
  context: {
    sessionId: string;
    workerId: string;
    repositoryId?: string;
    cwd: string;
    /**
     * Additional confinement roots (besides `cwd`) that the subprocess's
     * builtin `Read` tool may open. Absent/empty = no extra roots (today's
     * behavior, unchanged). This exists so `openai-api`'s own `Read` tool
     * (confined to `cwd` via `resolveConfinedPath`) can reach message
     * attachments saved to a shared per-OS-user upload directory outside the
     * session's worktree. `claude-sdk`'s native `Read` tool ignores this
     * field -- it is not ours to confine, and a live probe confirmed it can
     * already open files outside `cwd` under our production
     * `permissionMode`.
     */
    attachmentRoots?: string[];
    /**
     * Memory layer (epic #1636 Phase 2): the absolute path of this worker's
     * server-owned memory directory (`<session data base dir>/memory/<definitionId>/`,
     * plus a cwd-slug segment for quick sessions), created and verified by
     * `EmbeddedAgentWorkerService.activate` before every spawn. The loop
     * reads `<memoryDir>/MEMORY.md` as the sixth instruction layer and
     * (openai-api) forwards the path to `Read`/`Write`/`Edit` as
     * `BuiltinToolContext.memoryRoot`. Optional on the wire ONLY for two
     * reasons: schema compatibility with existing `init` fixtures and probes
     * (none of which has a memory directory), and the verification plan's
     * polarity seam (a server whose `ensureMemoryDirFn` is wrapped to return
     * `undefined`). The production server ALWAYS sends it -- for every
     * definition, on every engine, on every activation; there is no
     * per-definition memory toggle. A production `init` frame without it is
     * a bug, not a configuration.
     */
    memoryDir?: string;
  };
  systemPrompt?: string;
  // undefined = apply the loop's own default tool set, [] = no builtin tools, explicit array = exact set
  enabledTools?: EmbeddedAgentToolName[];
  instructions?: string[];
  maxToolIterations: number;
  restoredConversation?: EmbeddedAgentRestoredMessage[]; // Transcript Restore (#1123); absent = fresh conversation (today's v1 behavior)
  /**
   * Compaction's activation-time configuration. `auto` is the WORKER's
   * toggle (`EmbeddedAgentWorker.autoCompaction`), not a definition field --
   * the decision belongs to the conversation in front of the user. The other
   * two come from the definition and are only meaningful to `openai-api`,
   * which computes the ratio itself; `claude-sdk` hands `auto` to the SDK
   * and lets it decide when.
   *
   * `contextWindowTokens` absent means `openai-api` auto compaction can
   * never fire: no denominator, therefore no ratio. That is a deliberate
   * structural gate, not a defaulted guess at the model's window.
   */
  compaction: { auto: boolean; contextWindowTokens?: number; threshold?: number };
};

/**
 * Commands the server writes to the subprocess stdin (one single-line JSON per
 * line, all carrying `v: 1`). The first command MUST be `init`; the loop exits
 * with code 2 if the first parsed line is not a valid `init`.
 */
/**
 * The newest authoritative context reading found in a restored worker's
 * persisted log, carried on the `init` command so the
 * subprocess's restore-boundary compaction check can be decided by a
 * MEASUREMENT rather than by re-estimating the reconstructed text.
 *
 * Why it exists: `estimateTokensFromChars` sums message `.content` only,
 * while the request a provider actually prices also carries every published
 * tool schema. That makes the estimate systematically low by roughly a fixed
 * per-worker constant -- measured on a real instance at 1102 estimated
 * against 6722 reported for the same request. Against a small declared
 * window that constant is the dominant term, and a conversation that would
 * overflow can sit below the threshold and compact nothing.
 *
 * `estimated` is the reading's OWN honesty, carried forward unchanged: a
 * provider that never sends `usage` leaves the loop falling back to the
 * estimator, and a reading born that way must not arrive here claiming to be
 * a measurement.
 */
export interface EmbeddedAgentRestoredUsage {
  promptTokens: number;
  estimated: boolean;
}

export type EmbeddedAgentCommand =
  | (EmbeddedAgentInitCommandBase & {
      engine: 'openai-api';
      /**
       * `reasoningEffort` (agent-surface.md Ruling 3, #1554): the resolved
       * worker-override-beats-definition-default value, or absent when no
       * override is set for this worker. Pass-through to the provider's
       * chat.completions request body `reasoning_effort` field
       * (`openai-chat-adapter.ts`) -- no local value validation at this
       * layer; not every OpenAI-compatible provider honors it, the provider
       * is the authority (see `EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES`
       * for the capability declaration).
       */
      provider: {
        baseUrl: string;
        model: string;
        apiKey?: string;
        reasoningEffort?: string;
        // Pass-through of the definition's provider.supportsImages.
        supportsImages?: boolean;
      };
      /**
       * Transcript Restore: the newest authoritative context reading from
       * the persisted log, seeding the restore-boundary compaction check.
       * See docs/design/embedded-agent-worker.md "Seed extraction". Absent when the worker never completed a turn (and
       * never compacted), which is a legitimate state -- the subprocess then
       * falls back to the estimator, bias and all.
       *
       * Lives on the `openai-api` arm rather than the shared base for the
       * same reason `resume` lives on the other one: `claude-sdk` carries
       * its own context state through the SDK resume and computes no ratio
       * of its own, so an init for that engine carrying a seed is not a
       * thing that should be representable.
       */
      restoredUsage?: EmbeddedAgentRestoredUsage;
      /**
       * Phase B (#1343 R4): the scoped-rule names a restored transcript's
       * `tool-result` events already carry as ACTIVATED (structurally, via
       * `EmbeddedAgentEvent`'s `tool-result` member's `activatedRules`
       * field -- never parsed out of `result`'s human-visible text; see
       * that field's doc comment for why). The subprocess pre-seeds
       * `RuleActivator` with these names so an already-delivered rule is
       * not re-sent after a restart. Absent or empty = nothing to seed.
       *
       * Lives on the `openai-api` arm for the same reason `restoredUsage`
       * does: `claude-sdk` resumes its own session state rather than being
       * handed a reconstruction (see `EmbeddedAgentInitCommandBase.restoredConversation`'s
       * doc comment on the claude-sdk branch below), so an init for that
       * engine carrying seeded rule names is not a thing that should be
       * representable.
       */
      activatedRuleNames?: string[];
      /**
       * Layer 2 PR E (#2365), revised by Layer 2 PR F3a (#2371): the
       * resolved, all-layer-merged {@link EmbeddedAgentSandboxConfig}, or
       * `null` ONLY when its resolution failed
       * (`EmbeddedAgentSandboxResolution`'s `'unresolved'` status) --
       * REQUIRED, never omitted. A resolved-but-disabled config
       * (`status: 'resolved', config.enabled: false`) is now sent as the
       * FULL config object, never collapsed to `null` (that collapse was
       * D2/E's original behavior; #2371 widened it). Same field, same
       * reduction (`wireSandboxConfig`, `embedded-agent-worker-service.ts`),
       * and the same rationale as the `claude-sdk` arm's own `sandboxConfig`
       * below -- see that field's doc comment for the full rationale. This
       * arm's `Bash` tool wraps through a per-command `srt` CLI process
       * (`sandbox-srt-wrap.ts`) rather than the SDK's native
       * `Options.sandbox`, since this engine does not use the Claude Agent
       * SDK at all; that wrap itself still gates on `config.enabled`
       * (`buildSrtSandboxWrapContext`), so a `!enabled` config still
       * produces no sandbox wrap. This arm's `Bash` tool (`bash.ts`) ALSO
       * reads `.bashRules` off this SAME field, independent of
       * `.enabled` -- see #2371.
       */
      sandboxConfig: EmbeddedAgentSandboxConfig | null;
      /**
       * What the `Bash` tool answers when it refuses because the policy is
       * unresolved: the file, the problem and the fix, built by the server
       * from the settings findings (`buildSandboxRefusalText`). Present only
       * when `sandboxConfig` is `null` and a finding blocks; absent, the
       * engine answers with its fixed sentence. Fixed for the activation.
       */
      sandboxRefusalText?: string;
    })
  | (EmbeddedAgentInitCommandBase & {
      engine: 'claude-sdk';
      // No apiKey -- absent by construction, not merely optional (§3.2).
      /**
       * `effort` (agent-surface.md Ruling 3, #1554): the resolved
       * worker-override value, or absent when no override is set. Named
       * `effort`, NOT `reasoningEffort` like the `openai-api` arm above --
       * mirrors the SDK's own `Options.effort` field name (one wire field
       * per parameter, semantics/naming per-engine; see the terminal-agent
       * precedent, `InternalAgentWorker.reasoningEffort` populating the
       * `{{ effort... }}` template variable). Values are a closed domain
       * (`EFFORT_LEVELS`); consumed at `sdk-engine.ts`'s `buildOptions()`.
       */
      provider: { model: string; effort?: EffortLevel };
      /**
       * Transcript Restore, R1: resume THIS SDK session instead of starting
       * a fresh one. Present only on a re-activation whose worker carries a
       * persisted `sdkSessionId` that the server's `getSessionInfo`
       * pre-flight found; absent on a first-ever activation, on a worker
       * with no id yet, and whenever the pre-flight came back empty.
       *
       * Lives on the `claude-sdk` arm rather than the shared base because
       * the other engine has no concept of it -- an `openai-api` init
       * carrying a `resume` is not a thing that should be representable.
       *
       * The engine has NO other source for a resume id (Appendix A's
       * re-scoped init pin): not `listSessions()`, not a scan of the SDK's
       * on-disk transcripts, not a value remembered from an earlier query.
       * It comes from the `workers` row through this field, or the session
       * is fresh.
       */
      resume?: { sdkSessionId: string };
      /**
       * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md
       * §4.5's D-B "the approval record"): the repository's current
       * `.mcp.json`-approval decisions, by server name and content hash, as
       * of activation time. REQUIRED (not optional) -- an absent field is a
       * schema validation error, never silently "no allowed servers": the
       * engine must never guess that omission means "nothing is approved
       * yet" versus "the server forgot to send the field".
       *
       * `hash` is `config_hash` from the `mcp_server_approvals` table (§4.5's
       * D-B), computed over the normalized `.mcp.json` entry BEFORE any
       * `${VAR}` expansion -- the entry the record's decision actually binds
       * to. The engine's own discovery loader
       * (`discoverProjectMcpServers`) recomputes the SAME hash over what it
       * reads from `.mcp.json` and compares by `{name, hash}` pair, so a
       * changed file content (a branch swap) is a different hash and
       * therefore not "allowed" even under the same server name.
       */
      allowedProjectMcpServers: Array<{ name: string; hash: string }>;
      /**
       * The per-user claude.ai connectors toggle: this user's
       * `disableClaudeAiConnectors` preference, resolved from
       * `session.createdBy`'s `users` row at
       * activation time. REQUIRED (not optional) -- an absent field is a
       * schema validation error, never "default to connectors on/off": the
       * `openai-api` arm has no representable analogue (no claude.ai
       * connectors concept), so this field is deliberately absent there
       * instead. No runtime setter exists (unlike `compaction.auto`); the
       * SDK only reads this at construction, so a preference change takes
       * effect at the worker's NEXT activation, not live. See
       * `packages/server/src/services/resolve-disable-claude-ai-connectors.ts`.
       */
      disableClaudeAiConnectors: boolean;
      /**
       * Layer 2 PR D2 (#2359) / Layer 2 PR E (#2365), revised by Layer 2 PR
       * F3a (#2371): the resolved, all-layer-merged
       * {@link EmbeddedAgentSandboxConfig}, or `null` ONLY when its
       * resolution failed (`EmbeddedAgentSandboxResolution`'s
       * `'unresolved'` status). REQUIRED, never omitted -- the server
       * ALWAYS computes this (reusing the SAME
       * `resolveEmbeddedAgentSandboxConfig` call PR C's gateway already
       * makes), so an absent field would be a server regression, not
       * "treat as disabled". A resolved-but-disabled config (`status:
       * 'resolved', config.enabled: false`) is now sent as the FULL config
       * object too, never collapsed to `null` (that collapse was D2/E's
       * original behavior; #2371 widened it) -- this arm's own
       * `Options.sandbox` builder (`buildSandboxOptions`) still gates on
       * `config.enabled` itself, so a `!enabled` config still produces no
       * `Options.sandbox`. `homeDir`/`gitCommonDir`/`gitDir` are resolved
       * LOCALLY inside the subprocess, which already runs as the correct
       * OS user for its whole life (see `sandbox-context-resolver.ts`'s
       * doc comment) -- sending them from the server would be resolving
       * them in the wrong process, the exact bug PR C's Overlay 3
       * correction fixed for the gateway.
       *
       * `bashRules` reaches this engine's own `Bash` tool too, but not
       * through the `BuiltinToolContext` mechanism the `openai-api` arm
       * uses (this engine uses the SDK's native `Bash` tool, not a
       * builtin): Layer 2 PR F3b (#2371's sibling, #2373) threads
       * `.bashRules` from THIS field into `SdkEngineDeps.bashRules`
       * (`main.ts`'s claude-sdk branch), enforced via a `PreToolUse` hook in
       * `sdk-engine.ts`'s `buildOptions()` -- the only interception point
       * available on an engine that does not own its own tool execution
       * (confirmed by `scripts/smoke/probe-sdk-pretooluse-bash-permission-gate.ts`'s
       * Step 0 probe: a hook denial blocks the native `Bash` tool even
       * under `permissionMode: 'bypassPermissions'`). Contrast the
       * `openai-api` arm's own `sandboxConfig` field above, whose doc
       * comment states where `.bashRules` is consumed on that arm
       * (`bash.ts`, #2371).
       *
       * Same field, same reduction, same rationale on the `openai-api` arm
       * (defined on that arm above): PR E wraps this engine's own `Bash`
       * tool through a per-command `srt` CLI process instead of the SDK's
       * native `Options.sandbox` (which this engine does not use at all).
       */
      sandboxConfig: EmbeddedAgentSandboxConfig | null;
      /** See the `openai-api` arm's `sandboxRefusalText`. */
      sandboxRefusalText?: string;
    })
  | {
      v: 1;
      type: 'user-message';
      id: string;
      text: string;
      // Attachment references the subprocess may resolve into real content
      // parts (image content blocks for image/* mime types under
      // EMBEDDED_AGENT_IMAGE_MIME_TYPES; path-only otherwise). Absent/empty
      // = no attachments, unchanged today.
      attachments?: EmbeddedAgentAttachment[];
    }
  | { v: 1; type: 'cancel' }
  /**
   * Compaction: the worker's auto-compaction toggle was changed while the
   * subprocess was running. Sent so the change applies without waiting for
   * the next activation. Not persisted (no command is), and idempotent --
   * re-sending the current value is a no-op.
   */
  | { v: 1; type: 'set-auto-compaction'; enabled: boolean }
  /**
   * agent-surface.md Phase 3: the worker's model / reasoning-effort /
   * context-window override was changed while the subprocess was running.
   * Sent so the change applies without waiting for the next activation,
   * and -- like `set-auto-compaction` above -- NOT gated on `turnActive`:
   * a durable configuration write must not be silently dropped because a
   * turn happened to be in flight, and each engine decides for itself when
   * the new values take hold.
   *
   * FULL STATE, never a delta. The server always sends the whole RESOLVED
   * effective triple, even for a one-field change, so the subprocess never
   * merges partial state and never has to know the precedence rules that
   * produced these values. Not persisted (no command is) and idempotent --
   * re-sending the current triple is a no-op.
   *
   * `model` is a required non-empty string (an effective model always
   * exists at the point the server sends this). `reasoningEffort` and
   * `contextWindowTokens` are nullable-but-REQUIRED: `null` means "no
   * override in effect", which is a value the subprocess must be able to
   * apply, whereas an absent key would be indistinguishable from "leave it
   * alone" and would reintroduce delta semantics.
   *
   * `reasoningEffort` is `string | null` here rather than the `claude-sdk`
   * init arm's `EffortLevel` picklist: ONE command shape serves both
   * engines, and the closed domain is enforced upstream by the shared
   * parameter validator before a value ever reaches this command.
   */
  | {
      v: 1;
      type: 'set-model-params';
      model: string;
      reasoningEffort: string | null;
      contextWindowTokens: number | null;
    }
  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5's
   * D-D "activation never waits" / D-E "containment"): the repository's
   * approved-project-MCP-server set changed while the subprocess was
   * running (a pending server was allowed, or the allowed set otherwise
   * changed). Only meaningful to `claude-sdk` -- `openai-api` has no MCP
   * discovery/approval concept -- but, like `set-model-params`, kept as ONE
   * command shape rather than an engine-discriminated pair; an engine with
   * no use for it simply never receives one.
   *
   * FULL STATE, never a delta, same contract as `set-model-params` and the
   * `init` command's field of the same name: `allowedProjectMcpServers` is
   * the FULL currently-allowed (name, hash) pair set -- never a partial
   * update, never `[]`-means-"unchanged".
   *
   * Architect ruling (B), 2026-09-21: NO server config (command/args/env/
   * url/headers) ever crosses this wire -- the server only ever knows names
   * and hashes (D-B / D-F). The subprocess resolves each pair against its
   * own `discoveredProjectMcpServers` (populated by
   * `discoverProjectMcpServers`, packages/embedded-agent/src/mcp-discovery.ts)
   * and composes the reserved pair (`agent-console`, `console`) itself --
   * the reserved pair is never part of this payload, matching how `init`'s
   * `allowedProjectMcpServers` never carries it either. A pair that does not
   * resolve (unknown name, or a hash that no longer matches the discovered
   * entry) is reported back on `mcp-servers-applied.errors`, never silently
   * dropped. Not persisted (no command is); the permission record (D-B) is
   * the durable store this command is derived from.
   */
  | { v: 1; type: 'set-mcp-servers'; allowedProjectMcpServers: Array<{ name: string; hash: string }> }
  /**
   * Slash commands, `console`-handled arm (#1572): a manual `/compact`
   * intercepted by the server (see `EMBEDDED_AGENT_SLASH_COMMANDS` in
   * `embedded-agent-slash-commands.ts`) rather than forwarded to the engine
   * as an ordinary user turn. Carries no other payload -- a pure trigger.
   * Only `openai-api`'s `AgentLoop` implements the corresponding
   * `Engine.compactNow()`; `claude-sdk`'s own `/compact` is `engine`-handled
   * (forwarded as a `user-message` the SDK interprets itself), so the
   * server never sends this command to a `claude-sdk` worker.
   */
  | { v: 1; type: 'compact' }
  | { v: 1; type: 'shutdown' };

/**
 * Why a `sdk-resume-failed` could not resume. SINGLE WRITER of these literals
 * -- the valibot picklist and every branch that reads the reason derive from
 * this constant rather than restating it, so a new reason cannot reach the
 * type without also reaching the wire schema.
 *
 * - `not-found`: the activation-time pre-flight RAN and the SDK reported that
 *   it could not find the session. **Not proof that the session is absent**
 *   -- on SDK `0.3.238` the store swallows read errors, so an EACCES, an
 *   EISDIR, or a malformed transcript all arrive here too (measured; see
 *   PS7's table in docs/design/embedded-agent-sdk-engine.md). It is a
 *   statement about one moment's read, which is exactly why the persisted id
 *   is kept for the next activation to try again. No resume was attempted
 *   and no turn was lost; the engine started fresh.
 * - `lookup-failed`: the pre-flight could not run at all -- the lookup itself
 *   raised. Not a verdict about the session either. Currently unreachable for
 *   the same measured reason `not-found` is over-broad: the SDK returns
 *   rather than throws. Kept as the shape for a version that propagates the
 *   error.
 * - `refused`: a resume WAS attempted and the SDK rejected it, which costs
 *   the turn that was in flight and leaves the query dead inside a live
 *   harness -- the server has to replace the incarnation, and a `turn-error`
 *   telling the user to resend is emitted alongside this event.
 *
 * **Only `refused` clears the persisted `sdkSessionId`.** The id was offered
 * and rejected, and re-offering it repeats the damage; the other two decided
 * before a resume was ever sent, so re-checking costs one pre-flight and no
 * turn. What clears a kept id is the fresh session superseding it at its
 * first `sdk-session-id` -- the right authority, because once the user has
 * spoken to the fresh session that session is the conversation.
 *
 * One event with a reason rather than three events: the reasons share a
 * subject (this id did not resume) and differ only in what the server does
 * next.
 */
export const SDK_RESUME_FAILURE_REASONS = ['not-found', 'lookup-failed', 'refused'] as const;

export type SdkResumeFailureReason = (typeof SDK_RESUME_FAILURE_REASONS)[number];

/**
 * Events the subprocess writes to stdout (one single-line JSON per line). These
 * are authored by the loop itself; the server parses them with the narrow
 * schema at the process boundary.
 */
export type EmbeddedAgentEvent =
  /**
   * `ready` means the engine is constructed and consuming. Project MCP
   * DISCOVERY (the loader's form (a) report) has already happened before
   * `ready`; the CLI's own init, including project MCP CONNECTION and its
   * form (b) status report at `system:init`, completes afterwards and
   * precedes the first turn -- a prompt delivered at `ready` waits in the
   * input queue. See docs/design/embedded-agent-sdk-engine.md Appendix
   * A.2's `ready` row for the measurement this records.
   */
  | { v: 1; type: 'ready' }
  | { v: 1; type: 'state'; state: 'active' | 'idle' }
  | { v: 1; type: 'assistant-delta'; turnId: string; text: string }
  | { v: 1; type: 'assistant-thinking-delta'; turnId: string; text: string }  // streamed reasoning/thinking chunk, no terminal counterpart — see turn-cycle doc
  | { v: 1; type: 'assistant-message'; turnId: string; text: string }
  | { v: 1; type: 'tool-call'; turnId: string; callId: string; name: string; args: unknown }
  | {
      v: 1;
      type: 'tool-result';
      turnId: string;
      callId: string;
      ok: boolean;
      result: string;
      /**
       * Phase B (#1343 R4): the scoped-rule names ACTUALLY activated by this
       * call (never the size-skipped ones), carried structurally alongside
       * `result`'s human-visible `[rule activated: <name>]` block. Restore
       * seeding (main.ts) reads this field, never `result`'s text -- a tool
       * output that happens to CONTAIN that literal substring (another
       * tool's own file content, coincidentally or maliciously) must never
       * be misread as a genuine activation marker. `result` itself is
       * UNCHANGED by this field's existence; this is an additional
       * structural carrier of the same fact, not a replacement for the
       * text. Absent when no scoped rule activated on this call.
       */
      activatedRules?: string[];
    }
  | { v: 1; type: 'turn-error'; turnId: string; message: string }
  | { v: 1; type: 'fatal'; message: string }
  /**
   * Compaction; emitted after every turn/compaction attempt that produced a
   * usable value.
   *
   * `appearsClamped` is window-declaration drift, signal 2: OUR inference,
   * from a measured signature, that this reading is the provider's own input
   * cap rather than the conversation's size. It carries no number on purpose
   * -- the inferred cap IS `promptTokens`, and a second copy of one value on
   * one reading is two things that can disagree. Contrast
   * `context-compacted`'s `providerStatedWindowTokens`, which is THEIR
   * number; two independent facts must not share one name.
   *
   * Three-valued by absence, and there is deliberately no `false`: missing
   * means "not inferred, OR a row written before this field existed", and no
   * consumer needs to assert that a reading was checked and found honest.
   * Test presence explicitly; never the event's truthiness.
   *
   * Old-client behaviour: these schemas are strict, so a bundle that predates
   * this field rejects the whole row rather than dropping the field -- which
   * is handled, not a gap. See `packages/shared/src/schemas/index.ts`'s header
   * for the standing ruling (reload heals the ordinary path; the degraded path
   * drops under the schema-version banner's declaration).
   */
  | { v: 1; type: 'context-usage'; promptTokens: number; estimated: boolean; appearsClamped?: true; model?: string }
  /**
   * Compaction's persisted boundary marker -- "one line marking the
   * compaction boundary appears in the transcript". Emitted immediately
   * before the atomic conversation replacement on `openai-api`, and on the
   * SDK's own `compact_boundary` for `claude-sdk`.
   *
   * `summary` is OPTIONAL because the two engines differ in what they can
   * offer: `openai-api` always has one (it authored the distillation),
   * while `claude-sdk` only has one if the SDK exposes it. A missing
   * summary renders as a plain boundary line, never as an error.
   *
   * `preTokens`/`postTokens` are how much context the compaction consumed
   * and produced. They exist because SDK-side compaction fidelity was
   * measured NON-DETERMINISTIC (see docs/design/embedded-agent-worker.md
   * § Compaction, "Summary fidelity"): the chosen response to that is to
   * make each compaction's aggressiveness VISIBLE rather than to build
   * machinery that tries to prevent it. A 102k -> 2.7k boundary reports its
   * own severity to the user. Both are optional for the same reason
   * `summary` is -- an engine that cannot supply them renders the plain
   * marker instead of a fabricated number.
   *
   * `preTokens` measures the distillation's INPUT, not the whole
   * pre-compaction conversation. For a FULL compaction those are the same
   * number, so this distinction is invisible. For a PARTIAL one (`coverage
   * === 'partial'`) the input is a narrowed tail suffix, so `preTokens` is
   * the suffix's size and under-reports the true before-size -- and it does
   * so exactly in the case that discarded the most, since a smaller input is
   * what a partial distillation feeds the provider. This is deliberate, not
   * a bug to fix by fabricating a whole-conversation estimate: `preTokens`
   * is the only REAL count available at emit time, and an estimate over the
   * full conversation would report smaller still (see
   * docs/design/embedded-agent-worker.md's "Measured: `E` under-counts"
   * note) besides mixing a measurement and a guess in one field. No
   * whole-conversation-size field is added for this reason -- see
   * `coverage` below for how the divergence is declared instead.
   */
  | {
      v: 1;
      type: 'context-compacted';
      source: 'auto' | 'manual';
      summary?: string;
      preTokens?: number;
      postTokens?: number;
      /**
       * Window-declaration drift, signal 3: the input limit the PROVIDER
       * named, when this compaction was forced by an over-window rejection
       * that stated one. Their number, extracted from a measured signature --
       * contrast `context-usage`'s `appearsClamped`, which is our own
       * judgement and therefore carries no number at all.
       *
       * Absent whenever no number was extracted, which is the ordinary case:
       * every rule upstream fails toward saying nothing rather than toward a
       * guess, because the consumer of this number tells an operator their
       * configuration is wrong.
       *
       * Old-client behaviour: strict schemas reject the whole row rather than
       * dropping an unknown field. See `packages/shared/src/schemas/index.ts`'s
       * header -- the ordinary path heals via the schema-version reload, and
       * the degraded path drops under the banner's declaration.
       */
      providerStatedWindowTokens?: number;
      /**
       * Whether the distillation summarised the WHOLE conversation
       * (`'full'`) or only a recent tail suffix of a longer one
       * (`'partial'`) -- a fact the marker previously had no way to state,
       * which left both the restore seed's totality claim and the
       * transcript's before-size display unable to distinguish the two
       * shapes.
       *
       * Three-valued by ABSENCE, and there is deliberately no third literal
       * for it: missing means UNKNOWN -- a row written before this field
       * existed -- and NEVER means `'full'`. No consumer may treat absence
       * as a totality claim: `buildCompactionSeedMessages` (embedded-agent)
       * and the transcript boundary label (client) both branch on all three
       * states explicitly rather than defaulting an absent value to
       * `'full'`.
       *
       * Old-client behaviour: strict schemas reject the whole row rather
       * than dropping an unknown field. See
       * `packages/shared/src/schemas/index.ts`'s header -- the ordinary path
       * heals via the schema-version reload, and the degraded path drops
       * under the banner's declaration.
       */
      coverage?: 'full' | 'partial';
    }
  /**
   * RETIRED (Context Handoff, #1122): no engine emits this any more --
   * `context-compacted` above replaced it in #1401.
   *
   * The member is deliberately RETAINED, along with its runtime schema, its
   * restore-boundary handling, and the client's render path. Persisted
   * transcripts written before the swap contain these rows; removing the
   * type would break replay at the PARSE step, before rendering is even
   * reached. Emission is retired; parse and render are legacy-only.
   */
  | { v: 1; type: 'context-handoff'; distillation: string }
  /**
   * SDK engine only; native engine never emits this. Emitted on activation
   * and on every SDK-session replacement — the worker's CURRENT SDK session
   * id is X, last-write-wins. (Phase 2's context-handoff reseed was the only
   * replacement that ever happened; #1401 retired it, so today the id is
   * emitted once per activation. The event stays a dedicated one rather than
   * a `ready` field because a future re-session — idle eviction's `resume`,
   * #1336 — would replace it again.)
   * See docs/design/embedded-agent-sdk-engine.md §4 "Process lifetime" row.
   *
   * IMPORTANT: because `ready` is decoupled from the SDK's own
   * `system:init` handshake (a live probe against SDK 2.1.233 found
   * `system:init` does not arrive until the first prompt is yielded — see
   * that same design doc's Appendix A.2 `ready` row), this event is NOT
   * emitted at activation time; it arrives only once the first turn's
   * `system:init` lands. A freshly-activated worker legitimately has no
   * `sdk-session-id` yet — a missing/null `sdkSessionId` on a
   * freshly-activated worker is a LEGITIMATE "no session to resume yet"
   * state, never a fault condition. Any persistence-layer reader or future
   * consumer (e.g. Phase E's resume logic) must treat its absence
   * accordingly, not as an error.
   */
  | { v: 1; type: 'sdk-session-id'; sdkSessionId: string }
  /**
   * Transcript Restore, R1: the engine was asked to `resume` a session and
   * the SDK refused it. The MACHINE-readable half of the failure -- the
   * human-readable half is the `turn-error` emitted alongside it, which
   * names the cause and tells the user their message needs resending.
   * Deliberately not one event doing both jobs: the server must never have
   * to string-match a `turn-error` message to decide what happened.
   *
   * Detection is structural, not textual (PS6,
   * docs/design/embedded-agent-sdk-engine.md §5): the query reached a
   * terminal error without ever having reported a `system:init`. It cannot
   * key on the result subtype -- `error_during_execution` is also what an
   * ordinary `interrupt()` produces -- nor on the SDK's error wording,
   * which is undocumented. What separates the two is causal: a cancel
   * always has a `system:init` behind it, because a turn was running; a
   * failed resume never does, because the session never started.
   *
   * `requestedSdkSessionId` is the id that failed, echoed so the server can
   * confirm it is clearing the id it actually asked for rather than one
   * that changed underneath it.
   */
  | {
      v: 1;
      type: 'sdk-resume-failed';
      requestedSdkSessionId: string;
      /** See {@link SdkResumeFailureReason}. */
      reason: SdkResumeFailureReason;
    }
  /**
   * agent-surface.md Phase 3: the engine's report on a `set-model-params`
   * command -- whether it could apply the new triple to the LIVE session.
   *
   * BOTH parameters apply live on BOTH engines, so no caller should expect a
   * restart. On `claude-sdk` the model goes through `Query.setModel` and the
   * effort through `Query.applyFlagSettings({ effortLevel })`, with `null`
   * for "no override" -- measured against the installed SDK, including that
   * clearing falls back to the SDK's own default rather than to a stale
   * query-time value, which is what a restart-without-override would have
   * produced anyway.
   *
   * `applied: true` is therefore the ordinary case on every path. `applied:
   * false` remains reachable and is deliberately a plain boolean with NO
   * accompanying reason: it reports a genuine engine-side refusal (a
   * `setModel` or `applyFlagSettings` call that threw), which is an honest
   * failure with no named cause to classify. There is no uninhabited
   * picklist here and no free-form `reason: string` standing in for one.
   *
   * `applied: false` is NEVER a silent no-op: the persisted `workers` row
   * was written before this command was sent and stays the truth regardless,
   * so a later activation reads the requested values from it. The event says
   * "not live", never "not saved".
   */
  | { v: 1; type: 'model-params-applied'; applied: boolean }
  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5):
   * the `claude-sdk` engine's own discovery of `.mcp.json` (project scope)
   * fired, reporting every entry it found plus each entry's decision against
   * the `allowedProjectMcpServers` the `init` command carried. Per §4.5's
   * D-D "activation never waits", discovery is NOT a one-time init-only
   * event: it can fire up to three times per activation (once at init-time
   * discovery, and potentially again if the CLI's own user/local-scope
   * config or the project `.mcp.json` file changes mid-session and is
   * re-read), so the server treats each arrival as LAST-WRITE-WINS over the
   * worker's persisted `mcpServers` state -- never an accumulation across
   * arrivals.
   *
   * `servers` reports EVERY discovered entry, including ones the engine will
   * never pass to the SDK (`decision: 'pending'` or `'rejected-reserved'` or
   * `'invalid'`) -- the approval-decision UI (PR-3) needs to show a pending
   * or rejected server, not just the allowed ones. `hash` is absent only for
   * an entry the loader could not normalize at all (`decision: 'invalid'`
   * with no computable hash); every other decision carries one, matching
   * `allowedProjectMcpServers`'s hash so the server can compare by
   * `{name, hash}` pair.
   *
   * `userLocalNamesUnavailable` reports that the CLI's own `~/.claude.json`
   * (User/Local scope) could not be read for the containment detector's
   * expected-name set (see §4.5 D-E's "wall") -- a read failure there is
   * declared here rather than silently narrowing what the detector expects,
   * so a false containment fatal is distinguishable from a genuine leak.
   * `mcpJsonError` is the analogous declaration for a `.mcp.json` parse/read
   * failure -- discovery never throws on either; both fall to an empty
   * reading with the failure named here instead.
   */
  | {
      v: 1;
      type: 'mcp-servers-discovered';
      servers: Array<{
        name: string;
        scope: 'project' | 'user' | 'local' | 'reserved' | 'connector';
        hash?: string;
        decision?: 'allowed' | 'pending' | 'rejected-reserved' | 'invalid';
        status?: string;
      }>;
      userLocalNamesUnavailable?: true;
      mcpJsonError?: string;
    }
  /**
   * epic #1636 Phase 5 PR-2: the engine's report on a `set-mcp-servers`
   * command -- whether the newly-allowed server(s) were added to the LIVE
   * session (via `Query.setMcpServers`, §4.5 D-D) or require a restart.
   *
   * `applied: false` with `reason: 'restart-required'` is the DECLARED
   * fallback §4.5 D-D names ("if the live add does not hold, the fallback is
   * restart-in-place, declared in the panel") -- not a silent failure: the
   * approval record (D-B) already carries the durable decision, so the
   * consequence of `applied: false` is purely "not live yet", mirroring
   * `model-params-applied`'s own "not live, never not saved" contract.
   * `reason` is otherwise a free-form string (an engine-side error message)
   * rather than a closed picklist -- unlike `model-params-applied`, which
   * has exactly one classified refusal shape today, a live MCP-server add
   * can fail for reasons the SDK itself does not enumerate.
   */
  | { v: 1; type: 'mcp-servers-applied'; applied: boolean; reason?: 'restart-required' | string; errors?: Record<string, string> };

/**
 * Events the subprocess writes that only the server consumes: never persisted,
 * never fanned out, and deliberately outside {@link EmbeddedAgentEvent} and
 * {@link EmbeddedAgentStreamEvent} so no client type can express one.
 *
 * `credential-source` is what the `claude-sdk` engine reports about the
 * credential it runs with, once per subprocess, at the first `system:init`.
 * The values come from the subprocess (which runs as the session's user):
 * a record of what the engine reported, not a proof. There is deliberately no
 * email, key, token or header field.
 */
export type EmbeddedAgentServerOnlyEvent = {
  v: 1;
  type: 'credential-source';
  apiKeySource: string;
  claudeCodeVersion: string;
  /** `'unavailable'`: `Query.accountInfo()` rejected or did not answer in time, so no account field follows. */
  accountInfo: 'ok' | 'unavailable';
  apiProvider?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
};

/**
 * Events the SERVER (not the loop) appends into the persisted stream so the
 * on-disk log is the complete transcript: the user message it forwarded to
 * stdin, and the row it writes when the subprocess exits. Clients that parsed
 * only `EmbeddedAgentEvent` would silently drop every user message and exit row
 * from replayed history.
 */
/**
 * Marker payload for a system-originated internal notification delivered as
 * a `user-message` server event. `kind`/`summary` derive
 * solely from the {@link PtyNotificationKind}-shaped params the notification
 * was composed from -- never from any reply-instructions suffix appended to
 * the delivered/persisted text (see
 * SessionManager.sendEmbeddedAgentSystemNotification).
 */
export interface EmbeddedAgentServerNotification {
  kind: PtyNotificationKind;
  summary?: string;
}

export type EmbeddedAgentServerEvent =
  | {
      v: 1;
      type: 'user-message';
      id: string;
      text: string;
      // Client-generated correlation id, echoed verbatim when the client
      // supplied one on the originating `embedded-user-message`. Separate
      // from the server-assigned `id` (which feeds the client entry key,
      // `user-${id}`) so a client-supplied value can never collide with or
      // pollute that key -- see docs/design/embedded-agent-worker.md. Absent
      // for server-originated sends (e.g. the initial prompt delivery),
      // which have no client to correlate with.
      clientMessageId?: string;
      // Present iff this user-message is a system-originated internal
      // notification (e.g. delivered via
      // SessionManager.sendEmbeddedAgentSystemNotification) rather than a
      // real human/API-caller message. This presence check IS the
      // discriminator -- there is no separate `origin` field that could
      // disagree with it.
      notification?: EmbeddedAgentServerNotification;
      // Mirrors the originating EmbeddedAgentCommand's `attachments`:
      // present iff the send included at least one attachment, so the
      // client can render a filename chip and restore can find the file.
      // Absent for sends with no attachments and for server-originated
      // sends (e.g. system notifications), which never carry attachments.
      attachments?: EmbeddedAgentAttachment[];
    }
  /**
   * Transcript Restore, R1 (the local half of #1273): the turn that was in
   * flight when this worker's previous incarnation died never reached a
   * terminal event. Appended at activation, immediately after the replay
   * that detected it, and rendered as a marker row so a conversation cut
   * off mid-turn says so instead of ending in silence.
   *
   * Detection (single writer:
   * docs/design/embedded-agent-sdk-engine.md Appendix A.3) is a
   * `user-message` with neither `state: 'idle'` nor `turn-error` after it.
   * `exited` is deliberately NOT terminal for this purpose.
   *
   * Server-authored, and deliberately NOT a synthesized `turn-error`: A.3's
   * rule is that the server does not forge engine-authored events. No
   * engine reported an error here, and inventing one would be a claim about
   * what the model did. This event states only what the server observed
   * about its own transcript.
   *
   * `turnId` is the unanswered `user-message`'s own `id`, so the client can
   * attach the marker to that turn rather than guessing from position.
   */
  | { v: 1; type: 'turn-interrupted'; turnId: string }
  /**
   * The server observed this incarnation's subprocess exit.
   *
   * `reason` is THREE-VALUED and its absence is a fourth state, so read it
   * with an equality test and nothing else:
   *
   * - The server stamps `reason` on every `exited` row it appends, so a live
   *   server always writes one of the three {@link ExitReason} values.
   * - **Absent means the row predates this field** -- a persisted transcript
   *   written by an older server. An absent `reason` must render exactly as
   *   it always did, which is why the field is optional rather than
   *   defaulted.
   * - Consumers therefore test `reason === 'evicted'`, NEVER `!reason` or a
   *   truthiness check: `!reason` folds a historical row in with a live
   *   eviction, and truthiness folds `managed` in with `evicted`.
   * - This is the single identifier for "this exit was an idle eviction".
   *   There is deliberately no parallel boolean to drift against it.
   */
  | {
      v: 1;
      type: 'exited';
      code: number | null;
      reason?: ExitReason;
      /**
       * A bounded tail of this incarnation's stderr, present ONLY when
       * `reason === 'unexpected'` and the subprocess wrote non-empty stderr.
       * Never present for `'managed'` or `'evicted'` exits -- a routine
       * deactivate or eviction should never carry leftover stderr as if it
       * explained anything. Absent means absent, never `''`; consumers test
       * `stderrTail !== undefined`, mirroring how `reason` is handled above.
       * Holds the last STDERR_TAIL_CAP characters (UTF-16 code units, not
       * bytes and not an overall wire-size bound -- JSON-escaping can inflate
       * the serialized size past a simple UTF-8 multiplier) -- see
       * embedded-agent-worker-service.ts.
       */
      stderrTail?: string;
    }
  /**
   * Transcript Restore, R2 (#1447 stage 4): a restore attempt failed to
   * reconstruct the persisted transcript (`RestoreReconstructionError` or
   * any other reconstruction failure). Appended to the SAME live stream in
   * place of R1's fallback reset -- every byte before it is retained for
   * DISPLAY, but the walk-back assembler and `reconstructConversation` must
   * never read past it: the NEXT restore's memory begins here, empty. This
   * is what turns a single corrupt region into a one-time loss instead of a
   * permanent restore-failure loop.
   *
   * A reconstruction BOUNDARY, the same class as `context-compacted` --
   * see `restore.ts`'s `BOUNDARY_EVENT_TYPES`. Deliberately NOT a
   * notification-field `user-message` row (#1351's class): that form is
   * restore-TRANSPARENT by design, and this marker must be the opposite of
   * transparent -- reconstruction must STOP here, never read through it.
   * Contrast with {@link EmbeddedAgentServerEvent}'s
   * `'restore-failure-declaration'` member below, which is transparent by
   * the same design decision, for the opposite reason: it declares an
   * asymmetry reconstruction must IGNORE, not a discard it must respect.
   *
   * Deliberately carries NO `summary` field, unlike `context-compacted`:
   * there is no summary to carry forward here -- memory starts from
   * nothing, not from a compaction's distillation of what came before. Its
   * absence is what makes the reconstruction caller's choice of seed
   * builder a compile-time distinction rather than a review convention --
   * see `conversation-seed.ts`'s `buildRestoreFailureSeedMessages`, and
   * `restore.ts`'s `boundarySummary` (never called for this member; the
   * caller branches before reaching it).
   */
  | { v: 1; type: 'restore-failure-boundary' }
  /**
   * Transcript Restore, R6 (#1447 stage 4): written into the
   * FRESH (post-reset) live file when R1's fallback reset runs for a
   * `claude-sdk` worker whose `sdkSessionId` survives the reset -- the SDK's
   * own session store still remembers the discarded conversation even
   * though the display no longer can. Declares that asymmetry so it
   * outlives the incarnation that discovered it: the incarnation-scoped
   * `restore-info` failure form (`sdkResumed`) is gone the moment that
   * incarnation's connections detach, but the SDK's memory persists, so the
   * declaration must too.
   *
   * `openai-api` fallback resets write no such row -- reconstruction IS
   * that engine's memory, so a Loss there is already symmetric and already
   * declared by the failure form. Only `claude-sdk` has a second store that
   * can outlive the display.
   *
   * Restore-TRANSPARENT (#1351's class), the OPPOSITE of
   * `'restore-failure-boundary'` above and deliberately so: that member
   * declares a discard reconstruction must RESPECT (stop there); this one
   * declares an asymmetry reconstruction must IGNORE (keep replaying
   * through it as ordinary noise -- see `restore.ts`'s `replayWindow`
   * Noise case group). It must never alter window semantics.
   */
  | { v: 1; type: 'restore-failure-declaration' };

/**
 * What actually lives in the worker output file and is replayed to clients.
 * The client parses persisted/replayed history with THIS union, never the
 * loop-only `EmbeddedAgentEvent` union.
 */
export type EmbeddedAgentStreamEvent = EmbeddedAgentEvent | EmbeddedAgentServerEvent;
