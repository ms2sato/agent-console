/**
 * The claude-sdk engine (docs/design/embedded-agent-sdk-engine.md): hosts a
 * Claude Agent SDK session inside the same subprocess harness the
 * openai-api engine (agent-loop.ts) runs in, mapping the SDK's own message
 * stream onto the SAME NDJSON event vocabulary the native engine emits (see
 * that document's Appendix A for the authoritative mapping table this file
 * implements).
 *
 * `query()` is called EXACTLY ONCE, at construction: one live SDK session per
 * engine instance, for the instance's whole life. (Phase 2 also called it on
 * every context-handoff reseed; handoff was retired by #1401, and with it the
 * only reason this engine ever replaced a live session.)
 * Turns within one session are pushed onto a live
 * `AsyncIterable<SDKUserMessage>` (`UserMessageQueue`) that the SDK reads
 * from -- this is the SDK's own streaming-input mechanism for a multi-turn
 * session on one `Query`, verified live against SDK 2.1.233 (see the design
 * doc and #1333's task notes).
 */

import {
  createSdkMcpServer,
  query,
  tool,
  type AgentDefinition,
  type EffortLevel,
  type McpServerConfig,
  type McpServerStatus,
  type McpSetServersResult,
  type Options,
  type AccountInfo,
  type Query,
  type SDKCompactBoundaryMessage,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
  type SandboxSettings,
  type SpawnedProcess,
  type SpawnOptions,
  type SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as v from 'valibot';
import { z } from 'zod';
import {
  checkBashPermission,
  CREDENTIAL_SOURCE_FIELD_MAX_LENGTH,
  CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH,
  DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS,
  SDK_TODO_WRITE_TOOL_NAME,
  type EmbeddedAgentAttachment,
  type EmbeddedAgentEvent,
  type EmbeddedAgentServerOnlyEvent,
  type EmbeddedAgentToolName,
} from '@agent-console/shared';
import {
  COMPACT_TOOL_DESCRIPTION,
  COMPACT_TOOL_NAME,
  COMPACT_TOOL_SCHEDULED_RESULT,
} from './compact-tool.js';
import { resolveImageAttachments, buildClaudeSdkUserContent } from './attachment-content.js';
import type { ClaudeSdkEngine, Engine } from './engine-types.js';
import { isAccountConnector, mcpServerOf, slugifyMcpServerName } from './mcp-names.js';
import type { RuleActivatorLike } from './rule-activation.js';
import {
  TodoWriteArgsSchema,
  TODO_WRITE_TOOL_DESCRIPTION,
  TODO_WRITE_TOOL_NAME,
  summarize as summarizeTodos,
  type TodoItem,
} from './tools/todo-write.js';

/**
 * The wire scope vocabulary an `mcp-servers-discovered` event's `servers[]`
 * entries carry (`EmbeddedAgentEvent`'s doc comment, `packages/shared`). Named
 * here so `classifyMcpServerScope`'s return type is anchored to it rather
 * than a locally re-typed literal union that could silently drift from the
 * wire picklist.
 */
type McpServerDiscoveredScope = 'project' | 'user' | 'local' | 'reserved' | 'connector';

type SystemInitMessage = Extract<SDKMessage, { type: 'system'; subtype: 'init' }>;
type CompactBoundaryMessage = Extract<SDKMessage, { type: 'system'; subtype: 'compact_boundary' }>;

// === Compile-time Type Assertions ===

/**
 * Pins that the SDK's own exported `SDKCompactBoundaryMessage` type still
 * declares `preserved_messages` and `preserved_segment` as keys of
 * `compact_metadata` -- the two fields `flushCompactionBoundary`'s
 * `coverage` derivation reads to tell a partial compaction from a full one
 * (see that method's doc comment for the hazard this pin exists to catch:
 * silently misreporting partial as full). If a future SDK version renames
 * or removes either field, this fails to compile instead of silently
 * reproducing the totality overclaim the `coverage` field exists to remove.
 *
 * The constraint is what makes the pin fire, established for exactly this
 * defect class: an earlier form resolved to `never` on drift and declared a
 * `const` of that type -- which compiles cleanly, because `declare`
 * introduces no assignment and so `never` has nothing to reject. Both
 * halves of the change are required -- `never` becomes `false`, AND `false`
 * must violate an `extends true` constraint; either alone leaves the pin
 * inert.
 *
 * SCOPE: this pin catches a SHAPE change (a renamed or removed field) only.
 * A SEMANTICS-only change -- the SDK keeps both field names but silently
 * stops setting them for a partial compaction, or reverses what their
 * presence means -- passes this pin unchanged; only
 * `flushCompactionBoundary`'s doc comment's re-verify instruction covers
 * that residual, because no type-level check can see a runtime behaviour
 * change in a third party's implementation.
 */
type Assert<T extends true> = T;
type _CompactMetadataHasPreservedMessages = Assert<
  'preserved_messages' extends keyof SDKCompactBoundaryMessage['compact_metadata'] ? true : false
>;
type _CompactMetadataHasPreservedSegment = Assert<
  'preserved_segment' extends keyof SDKCompactBoundaryMessage['compact_metadata'] ? true : false
>;
export type { _CompactMetadataHasPreservedMessages, _CompactMetadataHasPreservedSegment };
type ResultMessage = Extract<SDKMessage, { type: 'result' }>;
type ResultErrorMessage = Exclude<ResultMessage, { subtype: 'success' }>;
type StreamEvent = Extract<SDKMessage, { type: 'stream_event' }>['event'];
type AssistantMessagePayload = Extract<SDKMessage, { type: 'assistant' }>['message'];
type UserMessagePayload = Extract<SDKMessage, { type: 'user' }>['message'];
type ToolResultEvent = Extract<EmbeddedAgentEvent, { type: 'tool-result' }>;

/**
 * H2 (docs/design/embedded-agent-sdk-engine.md §5): calling `getContextUsage()`
 * immediately after a turn's `result` can throw "ProcessTransport is not
 * ready for writing" -- an encoded workaround for empirically observed
 * behavior, NOT a documented SDK contract. Retry-with-settle, not a bare
 * sleep: the budget below (5 settle gaps at 500ms = 2500ms across 6
 * attempts) comfortably exceeds both the originally observed settle window
 * and the AC's "at least 3 attempts spanning at least 2s total" floor.
 * Re-verify this constant pair on every SDK upgrade -- the SDK-bump
 * tracking issue's checklist carries this obligation. §5 is the canonical
 * source for this hazard's CURRENT epistemic status; do not infer it from
 * this comment.
 */
const CONTEXT_USAGE_SETTLE_DELAY_MS = 500;
const CONTEXT_USAGE_MAX_ATTEMPTS = 6;

/**
 * PS1 tripwire (docs/design/embedded-agent-sdk-engine.md §5): a drop of more
 * than this ratio between two consecutive context-usage polls is logged as an
 * anomaly.
 *
 * Its ROLE changed when compaction became a supported mode. The primary
 * detector of a compaction is now the SDK's own `compact_boundary` message,
 * which probe #1400 confirmed reaches the query iterator for both manual and
 * automatic firings. This ratio is the secondary detector, and it watches for
 * exactly one thing: a large drop with NO accompanying boundary. That is a
 * genuine anomaly in either mode, which is why the tripwire survives the
 * toggle being ON rather than being deleted with it.
 *
 * **The constant is configuration-relative, not universal.** What it measures
 * is `getContextUsage().totalTokens`, which includes a baseline of system
 * prompt plus tool definitions (~21.5k in the probe) that compaction does not
 * touch. Sensitivity therefore depends on the conversation-to-baseline ratio,
 * and the baseline itself varies with the definition's `instructions[]` and
 * tool set. Measured: near the auto-fire threshold a real compaction dropped
 * totalTokens by 74.9% (101588 -> 25544), comfortably over this bar; a manual
 * compaction of a small conversation dropped it by 2% (25308 -> 24792) and
 * does not trip it at all. The second case is harmless precisely because the
 * boundary event, not this ratio, is what surfaces a compaction.
 */
const MATERIAL_DROP_RATIO = 0.2;

/**
 * Name of the in-process SDK MCP server that serves the `Compact` tool. Short
 * on purpose: the SDK namespaces every MCP tool, so this string is visible to
 * the model and in the transcript as `mcp__console__Compact`.
 */
const COMPACT_TOOL_SERVER_NAME = 'console';
/** The tool's namespaced, model-visible name on this engine. */
export const SDK_COMPACT_TOOL_NAME = `mcp__${COMPACT_TOOL_SERVER_NAME}__${COMPACT_TOOL_NAME}`;
/**
 * The user message the `Compact` tool enqueues. Probe #1400 P2 confirmed the
 * SDK admits `/compact` pushed as an ordinary streaming-input user message and
 * answers with a `compact_boundary` on the query iterator.
 *
 * A conversation too short to compact is answered with an ordinary assistant
 * refusal ("Not enough messages to compact.") and NO boundary. That is a
 * result, not a failure: treating a missing boundary as "the command does
 * not exist" would be exactly the wrong inference.
 *
 * **This comment used to claim "the refusal is visible in the transcript
 * where the user can read it" -- that was FALSE until Finding #1 (#1572).**
 * This decline is a SYNTHETIC SDK reply (`model: "<synthetic>"`, no real API
 * call), and a synthetic reply arrives with NO `stream_event` at all -- no
 * delta, no `message_stop`, so `emitAssistantMessage`'s ordinary "always
 * emit" path never ran and the refusal was silently dropped: the user's own
 * `/compact` line appeared in the transcript, then nothing. It is true now
 * because `handleAssistantMessage`'s fallback (guarded by `sawTextDelta`,
 * see that field's doc comment) emits an `assistant-message` for any
 * `assistant` SDKMessage carrying text that never streamed a delta -- which
 * is exactly this decline's shape.
 */
const COMPACT_SLASH_COMMAND = '/compact';

/**
 * Builds the `Compact` tool definition for the in-process SDK MCP server.
 *
 * A named factory rather than an inline literal so the handler's contract --
 * "reserve, then answer with the same wording the openai-api engine uses" --
 * is directly exercisable in a test without reaching into the SDK's own
 * server internals to find the registered handler.
 */
export function createSdkCompactTool(onReserve: () => void) {
  return tool(COMPACT_TOOL_NAME, COMPACT_TOOL_DESCRIPTION, {}, async () => {
    onReserve();
    return { content: [{ type: 'text' as const, text: COMPACT_TOOL_SCHEDULED_RESULT }] };
  });
}

/**
 * Builds the `TodoWrite` tool definition for the in-process SDK MCP server:
 * serves the SAME contract `createTodoWriteTool()` implements
 * for the openai-api engine (`./tools/todo-write.js`), because the SDK's own
 * native `TodoWrite` was measured absent from the resolved CLI's reported
 * tool catalog (docs/design/embedded-agent-sdk-engine.md §4.1/§5.2) -- unlike
 * `Read`/`Glob`/`Grep`, this name does not reach the model merely by
 * appearing in `tools:`.
 *
 * `inputSchema` mirrors `TodoWriteArgsSchema`'s TOP-LEVEL shape only --
 * `todos` is an array of objects with `content`/`status`/`activeForm` keys
 * -- and stays maximally permissive at the LEAF level, where every field is
 * `z.unknown()`. This split is deliberate, not an oversight: the SDK
 * converts this zod shape into the JSON Schema it advertises to the model
 * (via its own MCP tool-catalog machinery), and a bare `z.unknown()` at the
 * top level gives the model no signal that `todos` must be a real array --
 * measured live (#1575): a real `claude-sdk-builtin` worker, given no
 * type hint, consistently sent `todos` as a JSON-*stringified* array
 * instead of a native one, across six consecutive attempts, and never
 * completed a single successful call. `z.array(z.object({...}))` fixes
 * that by advertising the correct top-level structure.
 *
 * The leaf fields stay `z.unknown()` so this is NOT a re-declaration of
 * `TodoWriteArgsSchema`'s full validation semantics in zod: zod-level
 * parsing runs BEFORE the handler and would reject or reshape a malformed
 * payload with its OWN error wording if it validated leaf content too,
 * which would make a malformed call fail with different text than the
 * openai-api engine's builtin gives for the identical input. A wrong
 * `status` enum value, a missing key, or a wrong leaf type all still reach
 * the handler unmodified and are rejected there by the SAME
 * `v.safeParse(TodoWriteArgsSchema, ...)` call below, mirroring
 * `todo-write.ts`'s `execute()` body -- so CONTENT-level malformed input
 * still fails with parity text. Only a STRUCTURAL violation (`todos` not an
 * array at all -- a string, a number, missing entirely) is now caught one
 * layer earlier, by the SDK's own MCP protocol-level schema rejection,
 * before the handler ever runs; that is a different, earlier failure mode
 * than the handler's parity-checked one, not a regression.
 *
 * State (`todos`) lives in this factory's own closure, per-incarnation only
 * -- the same shape `createTodoWriteTool()` uses, and for the same reason (a
 * fresh subprocess must start with an empty list). Nothing currently reads
 * this closure variable back out; kept anyway for parity with the
 * openai-api builtin's own shape rather than dropped as unused state.
 */
export function createSdkTodoWriteTool() {
  let todos: TodoItem[] = [];

  const inputSchema = {
    todos: z.array(
      z.object({
        content: z.unknown(),
        status: z.unknown(),
        activeForm: z.unknown(),
      }),
    ),
  };

  return tool(TODO_WRITE_TOOL_NAME, TODO_WRITE_TOOL_DESCRIPTION, inputSchema, async (args) => {
    const parsed = v.safeParse(TodoWriteArgsSchema, args);
    if (!parsed.success) {
      return {
        content: [{ type: 'text' as const, text: parsed.issues.map((issue) => issue.message).join('; ') }],
        isError: true,
      };
    }
    // Full replace, not merge -- mirrors todo-write.ts's execute().
    todos = parsed.output.todos;
    return { content: [{ type: 'text' as const, text: summarizeTodos(todos) }] };
  });
}

/** Text, a tool call or a tool result: something the pending turn shows. */
function isTurnOutput(message: SDKMessage): boolean {
  if (message.type === 'stream_event') return message.event.type === 'content_block_delta';
  return message.type === 'assistant' || message.type === 'user';
}

/**
 * Streaming-input queue backing `query()`'s `prompt: AsyncIterable<SDKUserMessage>`.
 * A pushed message is delivered to the next waiting `stream()` consumer
 * immediately; otherwise it buffers until the consumer catches up. `close()`
 * signals end-of-stream once any already-queued items have drained -- unused
 * (the live `Query` runs until `dispose()`), kept for shutdown-path
 * completeness.
 */
export class UserMessageQueue {
  private pending: SDKUserMessage[] = [];
  private waiter: ((msg: SDKUserMessage | null) => void) | null = null;
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(msg);
    } else {
      this.pending.push(msg);
    }
  }

  /** Signals end-of-stream; the generator returns after any already-queued items drain. */
  close(): void {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }

  async *stream(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      if (this.pending.length > 0) {
        yield this.pending.shift()!;
        continue;
      }
      if (this.closed) return;
      const msg = await new Promise<SDKUserMessage | null>((resolve) => {
        this.waiter = resolve;
      });
      if (msg === null) return;
      yield msg;
    }
  }
}

/**
 * Custom spawn override, passed as `Options.spawnClaudeCodeProcess`. Every
 * spawn of the actual `claude` CLI binary goes through this single function
 * (Reservation 1, docs/design/embedded-agent-sdk-engine.md §4 "Process
 * lifetime" row) -- a later idle-eviction phase has exactly one interception
 * point. We are ALREADY running as the correct OS user here: the outer
 * `spawnAsUser` elevation happened one layer up, in
 * embedded-agent-worker-service.ts, before this subprocess's own main.ts even
 * started -- this inner spawn needs no privilege elevation of its own. Node's
 * `ChildProcess` already satisfies `SpawnedProcess` structurally (stdin/stdout
 * streams, killed/exitCode/signalCode getters, on/once/off('exit'|'error',
 * ...), kill(signal)), so no adapter is needed.
 */
export function spawnClaudeCodeProcess(options: SpawnOptions): SpawnedProcess {
  return spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
  });
}

/** Bound on `Query.accountInfo()` for the `credential-source` event. */
const ACCOUNT_INFO_TIMEOUT_MS = 5000;

/** How long the CLI may stay silent after another's result was ignored
 * before the waiting turn is given up on. */
const IGNORED_RESULT_SILENCE_MS = 30_000;

/** `accountInfo()` did not answer within its bound. */
class AccountInfoTimeoutError extends Error {}

/** A constructor name that may be written to stderr as it is. */
const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

/**
 * All that is ever said about a failed `accountInfo()`: its kind. The message,
 * stack and cause may quote account data, so none of them is read.
 */
function accountInfoFailureKind(err: unknown): string {
  if (err instanceof AccountInfoTimeoutError) return 'timeout';
  const name: unknown = err === null || err === undefined ? undefined : err.constructor?.name;
  return typeof name === 'string' && SAFE_ERROR_NAME_PATTERN.test(name) ? name : 'Error';
}

/**
 * `Query.accountInfo()` under a bound. Its own timer rather than the engine's
 * `sleep` seam because this one has to be cleared once the call answers.
 */
async function accountInfoWithin(query: Query, timeoutMs: number): Promise<AccountInfo> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AccountInfoTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([query.accountInfo(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The account fields the `credential-source` event carries, picked one by one:
 * `AccountInfo` also holds the user's email, which must never leave this
 * process. Absent fields stay absent (a third-party provider reports almost
 * none of them), and each value is cut to its schema maximum.
 */
function pickAccountFields(
  info: AccountInfo,
): Pick<EmbeddedAgentServerOnlyEvent, 'apiProvider' | 'organization' | 'subscriptionType' | 'tokenSource'> {
  const { apiProvider, organization, subscriptionType, tokenSource } = info;
  return {
    ...(apiProvider !== undefined ? { apiProvider: apiProvider.slice(0, CREDENTIAL_SOURCE_FIELD_MAX_LENGTH) } : {}),
    ...(organization !== undefined
      ? { organization: organization.slice(0, CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH) }
      : {}),
    ...(subscriptionType !== undefined
      ? { subscriptionType: subscriptionType.slice(0, CREDENTIAL_SOURCE_FIELD_MAX_LENGTH) }
      : {}),
    ...(tokenSource !== undefined ? { tokenSource: tokenSource.slice(0, CREDENTIAL_SOURCE_FIELD_MAX_LENGTH) } : {}),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface SdkEngineDeps {
  cwd: string;
  /** The Claude Code binary to run (`claude-code-resolver.ts`). Always given to
   * the SDK, so that the SDK's own lookup is never used. */
  claudeCodePath: string;
  model: string;
  /**
   * agent-surface.md Ruling 3 (#1554): the resolved worker-override, or
   * absent when no override is set. Closed domain (`EffortLevel`); the
   * value reaching here has already passed the capability table's
   * `acceptedValues` check upstream (`embedded-agent-worker-service.ts`'s
   * `isEffortLevel` narrow) -- this file does no additional validation.
   */
  effort?: EffortLevel;
  /** Definition/init `systemPrompt`, appended to the SDK's own default preset. */
  systemPromptAppend?: string;
  enabledTools?: EmbeddedAgentToolName[];
  mcp: { baseUrl: string; token: string };
  emit: (event: EmbeddedAgentEvent | EmbeddedAgentServerOnlyEvent) => void;
  /**
   * DI seam for tests: how long `Query.accountInfo()` may take before the
   * `credential-source` event reports it unavailable. Defaults to
   * {@link ACCOUNT_INFO_TIMEOUT_MS}.
   */
  accountInfoTimeoutMs?: number;
  /** DI seam for tests; defaults to {@link IGNORED_RESULT_SILENCE_MS}. */
  silenceTimeoutMs?: number;
  /**
   * Compaction: the WORKER's auto-compaction toggle, composed into the SDK's
   * own `autoCompactEnabled` setting. Probe #1400 P1a confirmed the setting
   * both arrives and follows in all four directions, which is what let this
   * ship as a live toggle rather than an at-next-activation one.
   */
  autoCompaction: boolean;
  /**
   * The per-user claude.ai connectors toggle: this user's
   * `disableClaudeAiConnectors` preference, composed into the SDK's own
   * `Settings.disableClaudeAiConnectors`. ALWAYS explicit `true`/`false`
   * (same convention as `autoMemoryEnabled` below) -- there is no
   * optional/undefined third state. Unlike `autoCompaction`, there is NO
   * runtime setter for this: the SDK only reads `Options.settings` at
   * construction, so a preference change takes effect at the worker's next
   * activation, not live.
   */
  disableClaudeAiConnectors: boolean;
  /**
   * Transcript Restore, R1: the SDK session id to resume, or absent for a
   * fresh session. Comes from `init.resume.sdkSessionId` and NOWHERE else
   * -- the re-scoped init pin (docs/design/embedded-agent-sdk-engine.md
   * Appendix A) forbids this engine deriving a resume id of its own, so
   * there is deliberately no `listSessions()` call, no transcript scan, and
   * no memory of an earlier query's id anywhere in this file.
   */
  resume?: string;
  /** DI seam for tests; defaults to the real SDK `query` function. */
  queryFn?: typeof query;
  /** DI seam for tests: the H2 retry-with-settle delay. Defaults to a real setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Message-attachment resolution: confinement roots an attachment
   * path must resolve under before its bytes are read into a content block.
   * Absent/empty = no extra roots, matching pre-existing behavior for a turn
   * with no attachments.
   */
  attachmentRoots?: string[];
  /**
   * Lazy scoped-rule activation (#1343 Phase B, claude-sdk slice): the SAME
   * `RuleActivator` instance the openai-api engine's `CompositeToolExecutor`
   * uses (rule-activation.ts's doc comment, "R1: One activator, two
   * adapters") -- this engine's `PostToolUse` hook (see `buildOptions`) is
   * the SDK arm's only consumer of it. Required, not optional: main.ts
   * always constructs one (even when `scopedRules` is empty, in which case
   * `matchScopedRules` simply never matches anything), so there is no
   * legitimate "no activator" case to default around.
   */
  ruleActivator: RuleActivatorLike;
  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5
   * D-B / D-F, Architect ruling (B), 2026-09-21): EVERY entry
   * `discoverProjectMcpServers` (mcp-discovery.ts, main.ts's caller) found in
   * `.mcp.json`, keyed by name -- including a currently-`pending` entry, not
   * only the `allowed` subset. This is the ONLY place a real server config
   * (command/args/env/url/headers) lives in this process; the server never
   * holds one, so `setMcpServers`'s (name, hash) pairs are resolved against
   * this map rather than carrying configs on the wire. Never contains the
   * reserved pair (`agent-console` / `console`) -- `discoverProjectMcpServers`
   * marks a reserved-named `.mcp.json` entry `rejected-reserved`, never
   * `allowed`/`pending`, so it never reaches this map. Empty when `.mcp.json`
   * declares nothing, or for a quick session with no repository.
   */
  discoveredProjectMcpServers: Map<string, { hash: string; config: McpServerConfig }>;
  /**
   * epic #1636 Phase 5 PR-2 (§4.5 D-E "the door"): the `init` command's own
   * `allowedProjectMcpServers` field, passed straight through by main.ts --
   * the repository's currently-allowed (name, hash) pairs at ACTIVATION time.
   * The constructor resolves each pair against
   * {@link discoveredProjectMcpServers} to build the INITIAL
   * `Options.mcpServers` project subset; a pair that does not resolve against
   * discovery (should not normally happen -- both inputs are derived from the
   * same activation-time discovery pass -- but defensive) is silently
   * skipped at construction rather than thrown on, since this is a much
   * rarer edge case than a LIVE `setMcpServers` mismatch (see that method's
   * own doc comment, which DOES report a mismatch, because there the two
   * inputs can genuinely have drifted apart since construction).
   */
  initialAllowedProjectMcpServers: Array<{ name: string; hash: string }>;
  /**
   * §4.5 D-E "the wall": the CLI's own User-scope and Local-scope (this
   * `cwd`) server NAMES, read once at activation by `readUserLocalMcpNames`
   * (main.ts) -- never their configs, which the CLI loads on its own under
   * `settingSources: ['user', 'local']`. `unavailable: true` means
   * `~/.claude.json` could not be read for this purpose; per §4.5, that is a
   * FAIL-CLOSED condition: `userLocal` is then treated as EMPTY regardless of
   * its actual contents, so a legitimate user/local-scope server reads as
   * unexpected (fatal) rather than silently narrowing the detector's
   * tolerance. `userLocal` combines BOTH scopes into one set (the loader has
   * no reason to keep them apart for this purpose) -- `mcp-servers-discovered`
   * events therefore report a name found here as `scope: 'user'`, a
   * documented simplification, never `'local'`.
   */
  expectedMcpServerNames: { userLocal: Set<string>; unavailable: boolean };
  /**
   * §4.5's "Subagents" discovery rule: `.claude/agents/*.md` definitions
   * discovered by `discoverProjectAgents` (main.ts), passed through
   * `Options.agents` -- but ONLY when `'Task'` is enabled (`buildOptions()`
   * omits the `agents` key entirely otherwise, never an empty object). Empty
   * when discovery found nothing, or when `'Task'` is not enabled (main.ts
   * skips discovery entirely in that case).
   */
  agents: Record<string, AgentDefinition>;
  /**
   * Layer 2 PR D2 (#2359): the already-built `Options.sandbox` value, or
   * `undefined` when the resolved policy is disabled or unresolved. Built by
   * the CALLER (`main.ts`, via `buildSandboxOptions` in
   * `sandbox-options-builder.ts`) BEFORE `createSdkEngine` is called -- this
   * class does no git resolution and no async work for this, only consumes
   * the value synchronously in `buildOptions()`, matching every other dep on
   * this interface.
   */
  sandboxOptions?: SandboxSettings;
  /**
   * Layer 2 PR F3b (#2373): this agent's OWN Claude Code Bash permission
   * rules (deny/ask/allow), enforced against the SDK's NATIVE `Bash` tool
   * via a `PreToolUse` hook in `buildOptions()` -- UNCONDITIONALLY,
   * regardless of whether the OS-level sandbox ({@link sandboxOptions}
   * above) is enabled or disabled for this worker (the "Final-state
   * principle" in `docs/design/embedded-agent-os-sandbox.md`). This engine
   * does not own its own tool execution (the SDK's internal loop runs
   * `Bash` directly), so a hook is the only interception point available --
   * confirmed by Step 0's probe
   * (`scripts/smoke/probe-sdk-pretooluse-bash-permission-gate.ts`): a
   * `PreToolUse` hook's `permissionDecision: 'deny'` blocks the native
   * `Bash` tool even under `permissionMode: 'bypassPermissions'` (P1), and
   * `canUseTool` is never consulted once a hook denies (P4). Built by the
   * CALLER (`main.ts`) -- `init.sandboxConfig?.bashRules`, passed through
   * verbatim. `undefined` means ONLY that `init.sandboxConfig` was `null`,
   * i.e. the server's resolver threw (`'unresolved'`) -- NEVER "no
   * settings exist", which resolves server-side to a real, non-null
   * config (empty rules included) and so never reaches here as `undefined`.
   * The `PreToolUse` hook REFUSES the call when this is
   * `undefined`, the same fail-closed rule `bash.ts`'s own check applies
   * on the `openai-api` arm for the identical trigger -- it no longer
   * defaults to empty rules.
   */
  bashRules?: { deny: string[]; ask: string[]; allow: string[] };
  /** `init.sandboxRefusalText`: the hook's deny reason, in place of its fixed
   * sentence, when {@link bashRules} is absent. */
  sandboxRefusalText?: string;
}

/**
 * The claude-sdk engine. See the module header for the overall shape; see
 * docs/design/embedded-agent-sdk-engine.md Appendix A for the per-event
 * mapping this class implements in `handleMessage` and its helpers.
 */
export class SdkEngine implements ClaudeSdkEngine {
  readonly kind = 'claude-sdk' as const;
  private readonly deps: SdkEngineDeps;
  private readonly queryFn: typeof query;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly enabledToolNames: EmbeddedAgentToolName[];
  private readonly allowedToolNames: Set<string>;
  private readonly queue = new UserMessageQueue();
  private readonly query: Query;
  /**
   * The reserved `agent-console`/`console` pair's own config/instance, built
   * ONCE (before the first `buildOptions()` call) and reused verbatim by
   * every later `applyMcpServersOnce` call -- never reconstructed. This is
   * what makes "reuse the SAME instance" (§4.5 PR-2's `setMcpServers`
   * premise, `probe-sdk-phase5-pr2-premises.ts` P-a) true by construction
   * rather than by convention: a second `createSdkMcpServer(...)` call would
   * be a DIFFERENT in-process server object carrying its own (functionally
   * identical, but distinct) `Compact`/`TodoWrite` tool closures, and P-a
   * never measured that shape -- only re-passing the SAME instance was
   * confirmed to keep the server connected across a live `setMcpServers` call.
   */
  private readonly reservedMcpServers: {
    'agent-console': McpServerConfig;
    [COMPACT_TOOL_SERVER_NAME]: McpServerConfig;
  };
  /**
   * The INITIAL `Options.mcpServers` project subset, resolved once in the
   * constructor from {@link SdkEngineDeps.initialAllowedProjectMcpServers}
   * against {@link SdkEngineDeps.discoveredProjectMcpServers} -- a pair whose
   * name/hash both match a discovered entry contributes its config here; a
   * pair that does not resolve is silently skipped (see
   * `initialAllowedProjectMcpServers`'s own doc comment for why). Never
   * recomputed after construction, and read ONLY by {@link buildOptions} to
   * compose the construction-time `Options.mcpServers` -- this is the CONFIG
   * map, kept deliberately separate from NAME-membership tracking, which
   * lives entirely in {@link currentProjectMcpServerNames} instead. A later
   * live change reaches the SDK session only through {@link setMcpServers},
   * which mutates that set, never this map -- `buildOptions()` is called
   * exactly once, at construction, and must keep sending whatever was
   * resolved here regardless of what happens to the set afterwards.
   */
  private readonly initialProjectMcpServers: Record<string, McpServerConfig>;
  /**
   * §4.5 D-D "activation never waits" / D-E "the wall": the SINGLE mutable
   * source of truth for which project-scope server NAMES the SDK session
   * currently holds live -- seeded in the constructor from
   * `Object.keys(initialProjectMcpServers)` (the activation-time allowed
   * set) and thereafter owned exclusively by {@link applyMcpServersOnce}.
   * Read ONLY by {@link classifyMcpServerScope}'s `'project'` branch.
   *
   * Collapsed from two separate structures -- an immutable check against
   * `initialProjectMcpServers`'s keys, plus a SEPARATE, add-only
   * `liveAddedMcpServerNames` set -- into this one mutable set, because the
   * two-structure version had a hole the add-only fix never closed: a name
   * present at ACTIVATION but later REVOKED by a live `setMcpServers` call
   * that omitted it (full-state-replace semantics -- see this class's
   * `setMcpServers`) still read as `'project'` scope forever, since
   * `initialProjectMcpServers`'s keys were checked UNCONDITIONALLY and never
   * mutated. Collapsing name-membership into one set closes that hole: there
   * is now exactly one place the invariant "the wall's project-scope
   * membership equals EXACTLY what the SDK currently holds live" can ever be
   * wrong, for BOTH the initial set and anything added or revoked afterwards.
   *
   * NOT add-only, and never a monotonic history: `Query.setMcpServers` is a
   * full-state replace (same contract as `pairs` itself -- see
   * {@link setMcpServers}'s doc comment), so a name omitted from a later
   * successful call is no longer live, and this set is REPLACED (not
   * unioned) with exactly that call's resolved names once it succeeds --
   * otherwise a revoked name would still read as `'project'` scope here
   * after the SDK itself has dropped it, defeating the §4.5 D-E containment
   * wall for exactly the revocation it exists to catch. WHILE a call is in
   * flight, this set is first EXTENDED (union of the pre-call snapshot and
   * the newly-resolving names) BEFORE the live `Query.setMcpServers` call in
   * {@link applyMcpServersOnce}, so a `system:init`/status update racing in
   * from the SDK during that call is never fatal'd for a name this call is
   * in the middle of legitimately adding OR revoking. On failure (the SDK
   * call throws), the pre-call snapshot is restored verbatim -- a
   * deliberate, conservative-under-uncertainty choice: a throw means the
   * call's actual effect on the SDK's live state is UNKNOWN, and restoring
   * the last-known-good state is safer than either optimistically dropping
   * a name that may still be live (a false-fatal on a healthy server) or
   * optimistically keeping whatever the failed call attempted (accepting a
   * name that may actually be gone). See the required throw-restore pins in
   * `__tests__/sdk-engine.test.ts` for this reasoning applied to both the
   * initial set and a live-added name.
   */
  private currentProjectMcpServerNames: Set<string>;

  private currentTurnId: string | null = null;
  private iterationText = '';
  private currentTurnDeferred: { resolve: () => void } | null = null;
  private dead = false;
  /**
   * Serializes BOTH {@link setModelParams}'s and {@link setMcpServers}'s live
   * writes onto ONE shared chain -- renamed from `modelParamsChain` when
   * `setMcpServers` was added (epic #1636 Phase 5 PR-2) specifically so a
   * model/effort change and an MCP-server change can never run their live SDK
   * writes concurrently or interleaved with each other, not only within
   * themselves. See {@link setModelParams}'s doc comment for why arrival
   * order has to be preserved; the chain itself is just "each link starts
   * only after the previous one SETTLES", regardless of which of the two
   * kinds of call appended it.
   */
  private liveWritesChain: Promise<void> = Promise.resolve();
  /**
   * Set by `cancel()`, reset at the top of every `runTurn`. Two readers: a
   * turn still resolving its attachments has pushed nothing for `interrupt()`
   * to act on, so it must not push afterwards; and a canceled turn takes the
   * next result that names no message (see {@link isAnothersResult}).
   */
  private cancelRequested = false;
  /** The uuids pushed for the pending turn: its message and any `/compact`. */
  private readonly turnMessageUuids = new Set<string>();
  /** Running since another's result was ignored, until the next SDK message. */
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** `null` until this turn ignores a result; then whether output followed. */
  private outputSinceIgnoredResult: boolean | null = null;

  /**
   * Finding #1 (#1572): has a real `content_block_delta` `text_delta`
   * arrived for the assistant response currently in flight? A SYNTHETIC
   * local-command reply (e.g. `/compact`'s "too short to compact" decline)
   * never streams any `stream_event` at all -- so `message_stop` never
   * fires, `emitAssistantMessage` (the ordinary "always emit, even empty"
   * path) never runs, and the reply would otherwise be silently dropped:
   * the user's own `/compact` line appears in the transcript, then
   * nothing. `handleAssistantMessage`'s fallback below is the only place
   * this text ever reaches the transcript.
   *
   * Reset happens ONLY in `handleAssistantMessage`, unconditionally, right
   * after the fallback check -- deliberately NOT in `emitAssistantMessage`
   * (the `message_stop` handler). `handleAssistantMessage`'s own doc
   * comment documents an observed race for `tool_use` blocks: their
   * `assistant` SDKMessage can arrive before OR AFTER `message_stop`'s own
   * `assistant-message` emit. Nothing rules out the same race for the TEXT
   * block's `assistant` SDKMessage. If `emitAssistantMessage` reset this
   * flag at `message_stop` and the text block's own message arrived later,
   * the fallback would fire a second time and double-emit text already
   * delivered via the delta path.
   *
   * Resetting only in `handleAssistantMessage` is safe because that method
   * fires at least once per iteration (one `assistant` SDKMessage per
   * completed content block, and every response has at least one block):
   * by the time the NEXT iteration's own deltas could start, this
   * iteration's flag has already been cleared by its own last
   * `handleAssistantMessage` call. See the required pins in
   * `__tests__/sdk-engine.test.ts` for the polarity/no-double-emit
   * measurements this reasoning rests on.
   *
   * Architect review, #1584 (F3): does the per-`assistant`-SDKMessage
   * reset double-emit `assistant-message` on a TOOL-USING turn, where
   * multiple `assistant` SDKMessages arrive within one turn (one per
   * completed content block)? Measured against
   * `__tests__/__fixtures__/tool-turn-real-sequence.ndjson` -- 37 real
   * `SDKMessage`s captured from two live tool-using turns against the actual
   * claude-sdk engine (a real `Read` tool call): each `assistant` SDKMessage's
   * `.content` array contains ONLY the block(s) for that specific occurrence
   * (thinking-only, text-only, or tool_use-only) -- never cumulative. Across
   * that real sequence, exactly two `assistant-message` events are produced
   * (one per `message_stop` boundary, matching the two real turns), and
   * exactly one `tool-call` event -- no double-emission. Pinned by
   * `__tests__/sdk-engine.test.ts`'s "Finding #3 (#1584)" describe block.
   */
  private sawTextDelta = false;

  /**
   * Transcript Restore, R1: has this query ever reported a `system:init`?
   *
   * The whole of the refused-resume detector (PS6). A query that was asked
   * to resume and reaches a terminal error without this ever having been
   * set did not merely fail a turn -- the session never started, because
   * the SDK could not find what it was asked to resume. Set once and never
   * cleared: one query per engine, so "ever" is the right tense.
   */
  private sawSystemInit = false;
  /** R1: a refused resume has already been reported; report it once. */
  private resumeFailureReported = false;

  /** S2: previous poll's usable totalTokens, for the PS1 material-drop
   * tripwire. `null` = no baseline yet. */
  private previousTotalTokens: number | null = null;

  /** Compaction: the worker's auto toggle, mirrored into the SDK's settings. */
  private autoCompaction: boolean;
  /**
   * The per-user claude.ai connectors toggle: this user's connectors
   * preference, mirrored into the SDK's settings at construction.
   * `readonly` -- no runtime setter exists for this field (see
   * `SdkEngineDeps.disableClaudeAiConnectors`'s doc comment).
   */
  private readonly disableClaudeAiConnectors: boolean;
  /**
   * Compaction: a `compact_boundary` observed during the current turn, and
   * the `compact_summary` the `PostCompact` hook delivered for it.
   *
   * Both are buffered and the marker is emitted once, at the turn's `result`.
   * The two signals arrive on INDEPENDENT paths -- the boundary on the query
   * iterator, the summary through the hook callback -- and their relative
   * order is not part of any contract we have measured. Emitting on whichever
   * arrives first would drop the summary in one of the two orderings; the
   * turn's `result` is the first moment both have definitely landed. This is
   * the same buffer-and-flush shape `pendingToolResults` uses for the
   * tool-call/tool-result ordering race, for the same reason.
   */
  private pendingCompactBoundary: CompactBoundaryMessage['compact_metadata'] | null = null;
  private pendingCompactSummary: string | null = null;
  /** Compaction: a `/compact` booked by the tool, sent at the turn boundary. */
  private pendingCompactCommand = false;

  /**
   * Ordering guard for the tool-call/tool-result race (see this file's
   * `handleAssistantMessage` / `handleUserMessage` doc comments): callIds
   * whose `tool-call` has already been emitted, and `tool_result`-shaped
   * events queued for a callId whose `tool-call` has NOT been emitted yet.
   * callIds are unique for the engine's whole lifetime (never reused across
   * turns), so neither structure is reset per-turn -- only drained.
   */
  private readonly emittedCallIds = new Set<string>();
  private readonly pendingToolResults = new Map<string, ToolResultEvent[]>();

  constructor(deps: SdkEngineDeps) {
    this.deps = deps;
    this.queryFn = deps.queryFn ?? query;
    this.sleep = deps.sleep ?? defaultSleep;
    const enabledToolNames = deps.enabledTools ?? DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS;
    this.enabledToolNames = [...enabledToolNames];
    this.allowedToolNames = new Set(enabledToolNames);
    this.autoCompaction = deps.autoCompaction;
    this.disableClaudeAiConnectors = deps.disableClaudeAiConnectors;
    // Built once, before the first (only) `buildOptions()` call, so
    // `applyMcpServersOnce` can reuse the SAME instance later -- see
    // `reservedMcpServers`'s own doc comment.
    this.reservedMcpServers = {
      'agent-console': {
        type: 'http',
        url: deps.mcp.baseUrl,
        headers: { Authorization: `Bearer ${deps.mcp.token}` },
        alwaysLoad: true,
      },
      // Compaction's `Compact` tool, served IN THIS PROCESS -- the handler
      // acts on state that lives here, and the server has no part in it
      // (docs/design/embedded-agent-worker.md § The `Compact` tool). The SDK
      // namespaces it, so the model sees `mcp__console__Compact` while the
      // openai-api engine's model sees plain `Compact`; the contract (no
      // parameters, reservation semantics, result wording) is identical.
      //
      // `TodoWrite` rides the SAME server, registered only when the
      // definition's `enabledTools` includes it -- unlike `Compact`, a
      // disabled `TodoWrite` must not even be reachable, so registration is
      // gated the same way the allowlist entry above is.
      [COMPACT_TOOL_SERVER_NAME]: createSdkMcpServer({
        name: COMPACT_TOOL_SERVER_NAME,
        tools: [
          createSdkCompactTool(() => this.reserveCompaction()),
          ...(this.allowedToolNames.has('TodoWrite') ? [createSdkTodoWriteTool()] : []),
        ],
      }),
    };

    // Resolve the INITIAL allowed set against discovery -- see
    // `initialProjectMcpServers`'s own doc comment. Built here, before
    // `buildOptions()` reads it, so a fresh `SdkEngineDeps` never needs a
    // second pass to populate it.
    this.initialProjectMcpServers = {};
    for (const pair of deps.initialAllowedProjectMcpServers) {
      const discovered = deps.discoveredProjectMcpServers.get(pair.name);
      if (discovered !== undefined && discovered.hash === pair.hash) {
        this.initialProjectMcpServers[pair.name] = discovered.config;
      }
      // A pair that does not resolve here is silently skipped -- see this
      // field's own doc comment on `SdkEngineDeps.initialAllowedProjectMcpServers`
      // for why construction-time drift is treated as a rarer, non-reported
      // edge case unlike the live `setMcpServers` mismatch.
    }
    // §4.5 D-E: seed the unified name-membership set from exactly what was
    // just resolved above -- see `currentProjectMcpServerNames`'s own doc
    // comment for why this is the ONLY place project-scope name membership
    // is tracked from here on (`initialProjectMcpServers` itself stays the
    // config map `buildOptions()` reads, untouched by this set's lifecycle).
    this.currentProjectMcpServerNames = new Set(Object.keys(this.initialProjectMcpServers));

    // The ONLY production call site for the SDK's query() function -- both
    // the DI seam Pin 1(a) exercises and the grep-containment target Pin 1(b)
    // verifies (see __tests__/sdk-engine.test.ts). Phase 2's `reseed` was the
    // second; it went with handoff (#1401), so containment is now exact.
    this.query = this.queryFn({ prompt: this.queue.stream(), options: this.buildOptions(deps.systemPromptAppend) });

    // Start the background stream consumer (detached, fire-and-forget)
    // BEFORE emitting `ready`, then emit `ready` synchronously -- NOT gated
    // on the SDK's own system:init handshake. A live probe against SDK
    // 2.1.233 found system:init does not arrive until the FIRST prompt is
    // yielded on the streaming-input generator (zero events of any kind
    // arrive on the query iterator while the queue is empty); the CLI
    // spawns declared MCP servers before any prompt (measured 2026-09-22,
    // Issue 1799: spawn reports 1.5-3.2 s after `ready` with no prompt
    // queued); system:init itself still does not arrive until the first prompt,
    // which is why `ready` stays decoupled from it. Gating `ready` on
    // system:init would deadlock every worker with no initial prompt
    // queued at activation. Consulted with the Architect, 2026-08-17:
    // ready is decoupled from system:init by design -- see
    // docs/design/embedded-agent-sdk-engine.md Appendix A.2, the `ready`
    // row's correction trail.
    void this.consumeLoop(this.query);
    this.deps.emit({ v: 1, type: 'ready' });
  }

  /**
   * Builds the `query()` Options battery. One call site now that `reseed` is
   * gone, but kept as a named builder: every Phase 1 pin (no `resume`,
   * allowlist `tools`, `spawnClaudeCodeProcess`, `settingSources: []`, no
   * `apiKey`) is asserted against its output, and a second hand-rolled
   * options object anywhere is the drift vector this exists to kill.
   */
  private buildOptions(systemPromptAppend: string | undefined): Options {
    // Defensive pin, not a runtime path meant to fire in production:
    // `discoverProjectMcpServers` (main.ts's caller) already marks a
    // reserved-named `.mcp.json` entry `rejected-reserved`, never
    // `allowed`/`pending`, so `initialProjectMcpServers` should never carry
    // either reserved name. Catches a caller regression rather than
    // tolerating a silent shadow of the reserved pair.
    for (const name of Object.keys(this.initialProjectMcpServers)) {
      if (name === 'agent-console' || name === COMPACT_TOOL_SERVER_NAME) {
        throw new Error(
          `SdkEngine's resolved initial project MCP servers must never contain the reserved name "${name}"`,
        );
      }
    }
    return {
      executable: 'bun',
      cwd: this.deps.cwd,
      model: this.deps.model,
      ...(this.deps.effort !== undefined ? { effort: this.deps.effort } : {}),
      // `Compact` is appended to the allowlist here rather than being a
      // member of `enabledToolNames`: it is a self-management tool, outside
      // the capability registry `enabledTools` configures, so no
      // representable definition can remove it (see compact-tool.ts).
      //
      // Measured (pinned SDK 0.3.238): a name in this array that the
      // resolved CLI does not recognize/support is silently DROPPED, not
      // rejected -- `query()` neither throws nor errors, it just omits the
      // name from what it actually enables. `TodoWrite` is one such name on
      // this pin: `tools: ['TodoWrite', 'Bash']` yields a `system:init`
      // catalog of `['Bash']` only, confirmed against positive controls
      // (`['Bash']` and `['Read','Glob','Grep']` both report back correctly).
      // There is no separate acceptance signal for this array -- the catalog
      // the CLI actually accepted is observable ONLY via what `system:init`
      // reports back (see `handleSystemInit`'s `reportedNonMcp` warn below).
      //
      // `TodoWrite`: unlike `Compact`, this is a real
      // capability tool governed by `enabledTools` -- its MCP-namespaced
      // name is appended ONLY when `TodoWrite` is itself enabled, and the
      // bare `'TodoWrite'` name (already present via `...this.enabledToolNames`
      // when enabled) stays in the array too, deliberately: a future SDK
      // build that starts natively recognizing it would still be caught by
      // `handleSystemInit`'s existing warn below.
      tools: [
        ...this.enabledToolNames,
        SDK_COMPACT_TOOL_NAME,
        ...(this.allowedToolNames.has('TodoWrite') ? [SDK_TODO_WRITE_TOOL_NAME] : []),
      ],
      mcpServers: {
        // The reserved pair -- built once in the constructor and reused
        // verbatim (never reconstructed here); see `reservedMcpServers`'s own
        // doc comment.
        'agent-console': this.reservedMcpServers['agent-console'],
        [COMPACT_TOOL_SERVER_NAME]: this.reservedMcpServers[COMPACT_TOOL_SERVER_NAME],
        // epic #1636 Phase 5 PR-2 (§4.5 D-E "the door"): the currently-allowed
        // `.mcp.json` (Project scope) servers at ACTIVATION time, resolved
        // once in the constructor -- see `initialProjectMcpServers`'s own doc
        // comment. Nothing else -- the reserved-name collision guard above is
        // what keeps this spread from ever shadowing the pair above it.
        ...this.initialProjectMcpServers,
      },
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      // epic #1636 Phase 5 PR-2, design II (§4.5 "Configuration"): the CLI
      // itself now loads the executing user's own User-scope and Local-scope
      // (this `cwd`) servers/CLAUDE.md/agents from `~/.claude.json` -- PS10
      // measured `['user','local']` loads BOTH scopes and NOTHING from the
      // worktree (no `.mcp.json`, no project CLAUDE.md/rules/agents), so
      // `'project'` stays deliberately OFF (§4.2's instruction-loader
      // argument: `loadInstructions` must not double-load with native
      // discovery). `strictMcpConfig` is deliberately NOT set -- PS11 found
      // it an MCP-only wall mutually exclusive with this design; §4.5 D-E's
      // detector (`handleSystemInit`) is the wall instead.
      settingSources: ['user', 'local'],
      // Layer 2 PR D2 (#2359): the OS-level sandbox for this engine's own
      // `Bash` tool, built by `main.ts` (via `buildSandboxOptions` in
      // `sandbox-options-builder.ts`) BEFORE `createSdkEngine` is called --
      // this class does no git resolution and no async work itself, only
      // consumes the already-built value synchronously here. Omitted
      // entirely (never an explicit `sandbox: undefined` key) when the
      // resolved policy is disabled or unresolved, so `Options.sandbox`'s
      // absence-means-no-wrap contract (D1 Measurement 1/2) is unchanged for
      // that case.
      ...(this.deps.sandboxOptions !== undefined ? { sandbox: this.deps.sandboxOptions } : {}),
      // §4.5's "Subagents" discovery rule: declared ONLY when `Task` is
      // enabled -- an omitted key here (never `agents: {}`) for a definition
      // that never enabled `Task` at all, mirroring how `tools:` above only
      // ever contains `Task` when it is in `enabledToolNames`.
      ...(this.allowedToolNames.has('Task') ? { agents: this.deps.agents } : {}),
      // Compaction: the SDK's own auto-compaction IS this engine's automatic
      // compaction; the worker's toggle drives it directly rather than
      // through any machinery of ours.
      //
      // Auto-memory disabled on this arm: per the ruling in
      // docs/design/embedded-agent-sdk-engine.md section 4.1 (the second
      // member of the account-scoped context class), the SDK's own
      // project-scoped MEMORY.md read channel is not this engine's
      // continuity mechanism -- it is claude-sdk-only, keyed by cwd (an
      // Orchestrator working across worktrees would fragment its memory per
      // worktree), lives in the OS user's own ~/.claude (unreachable across
      // users in multi-user mode), and would be a second, unmaintained
      // index in front of our own memory. Measured on SDK 0.3.238: the SDK
      // loads the project-scoped MEMORY.md at turn start and never writes.
      settings: {
        autoCompactEnabled: this.autoCompaction,
        autoMemoryEnabled: false,
        disableClaudeAiConnectors: this.disableClaudeAiConnectors,
      },
      // The `PostCompact` hook is the only path that carries the summary
      // text; the `compact_boundary` message on the iterator carries the
      // token counts but not the words. Both are needed for one marker --
      // see `pendingCompactBoundary`.
      hooks: {
        // Layer 2 PR F3b (#2373): this agent's own Bash permission rules
        // (deny/ask/allow), enforced against the SDK's NATIVE `Bash` tool.
        // `matcher: 'Bash'` (rather than in-callback filtering, the style
        // `PostCompact`/`PostToolUse` below use) because Step 0's P5 arm
        // measured it correctly scopes the hook to `Bash` calls only, never
        // firing for a sibling tool call in the same turn -- this hook has
        // no reason to run at all for a non-`Bash` tool, unlike
        // `PostToolUse`'s `RuleActivator`, which is itself the thing that
        // decides whether a tool name matches. See `SdkEngineDeps.bashRules`'s
        // doc comment for the full rationale and the probe that established
        // the premise. `command` is read off `tool_input.command` -- the
        // field name Step 0's P5(b) confirmed empirically (the vendored
        // `sdk.d.ts` types `tool_input` as untyped `unknown`).
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              async (input): Promise<SyncHookJSONOutput> => {
                if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return { continue: true };
                const command = String((input.tool_input as Record<string, unknown> | undefined)?.command ?? '');
                // `this.deps.bashRules` is `undefined` exactly when the
                // server's policy resolution was `'unresolved'` (see this
                // field's own doc comment) -- refuse rather than silently
                // letting every `Bash` call through unchecked.
                if (this.deps.bashRules === undefined) {
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason:
                        this.deps.sandboxRefusalText ??
                        "This agent's Bash permission policy could not be resolved; refusing to run this command.",
                    },
                  };
                }
                const permission = checkBashPermission(command, this.deps.bashRules);
                if (permission.decision === 'blocked' && permission.matchedRule) {
                  const { matchedRule } = permission;
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: `Blocked by this agent's Bash permission rule "${matchedRule.pattern}" (${matchedRule.mode}). Matched subcommand: "${matchedRule.subcommand}"`,
                    },
                  };
                }
                return { continue: true };
              },
            ],
          },
        ],
        PostCompact: [
          {
            hooks: [
              async (input) => {
                if (input.hook_event_name === 'PostCompact') {
                  this.pendingCompactSummary = input.compact_summary;
                }
                return { continue: true };
              },
            ],
          },
        ],
        // Lazy scoped-rule activation (#1343 Phase B, claude-sdk slice): Task
        // 0's probe (scripts/smoke/probe-sdk-post-tool-use-context.ts) proved
        // a `PostToolUse` hook's `additionalContext` reaches the model on
        // this SDK build, at sizes well past this codebase's own
        // RULES_LAYER_CAP_BYTES budget (~48KB observed, no ceiling found) --
        // per the Architect's binding ruling, there is NO separate hook-size
        // threshold here; `RuleActivator.activate`'s own budget check (see
        // rule-activation.ts) is the only size gating that exists, identical
        // to the openai-api engine's `CompositeToolExecutor` path.
        //
        // No `matcher` field -- filtering by tool name happens INSIDE the
        // callback via `RuleActivator.matchScopedRules` itself (which
        // already returns `[]` for any non-path-typed tool name), the same
        // way the `PostCompact` hook above has no matcher and filters via
        // `input.hook_event_name === 'PostCompact'` instead. The vendored
        // `sdk.d.ts`'s `HookCallbackMatcher.matcher` field has no documented
        // multi-tool-name syntax, so relying on `RuleActivator`'s own
        // name-keyed lookup -- already the single source of truth for "which
        // tools can match" (see rule-activation.ts's R3) -- is more robust
        // than guessing a matcher string format.
        PostToolUse: [
          {
            hooks: [
              async (input): Promise<SyncHookJSONOutput> => {
                if (input.hook_event_name !== 'PostToolUse') return { continue: true };
                const matched = this.deps.ruleActivator.matchScopedRules(input.tool_name, input.tool_input);
                if (matched.length === 0) return { continue: true };
                const activation = await this.deps.ruleActivator.activate(matched);
                if (activation === null) return { continue: true };
                return {
                  continue: true,
                  hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: activation.text },
                };
              },
            ],
          },
        ],
      },
      spawnClaudeCodeProcess,
      pathToClaudeCodeExecutable: this.deps.claudeCodePath,
      // Transcript Restore, R1: present iff the deps carried one. The
      // re-scoped Phase 1 pin (Appendix A's init row) is exactly this
      // biconditional -- `resume` appears in the options when it came from
      // deps, and never otherwise.
      ...(this.deps.resume !== undefined ? { resume: this.deps.resume } : {}),
      ...(systemPromptAppend !== undefined
        ? { systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: systemPromptAppend } }
        : {}),
    };
  }

  async runTurn(id: string, text: string, attachments?: EmbeddedAgentAttachment[]): Promise<void> {
    if (this.dead) {
      this.deps.emit({
        v: 1,
        type: 'fatal',
        message: 'SDK engine session already terminated; cannot start a new turn',
      });
      return;
    }
    this.currentTurnId = id;
    this.iterationText = '';
    this.cancelRequested = false;
    this.turnMessageUuids.clear();
    this.outputSinceIgnoredResult = null;
    this.deps.emit({ v: 1, type: 'state', state: 'active' });

    // A turn with no attachments must keep pushing onto the queue
    // SYNCHRONOUSLY, before any await -- callers rely on observing the push
    // immediately after calling `runTurn`, before the next synchronous
    // statement runs (see "sends /compact at the turn boundary, never
    // mid-turn" in sdk-engine.test.ts). Attachment resolution needs real fs
    // work and is unavoidably async, so that path pushes later -- but
    // `currentTurnDeferred` is installed synchronously in BOTH branches,
    // before any await, so a `result` message the background consumer
    // observes for this turn always has somewhere to resolve into, even if
    // it arrives before the (still-resolving) attachment content is pushed.
    if (attachments === undefined || attachments.length === 0) {
      return new Promise<void>((resolve) => {
        this.currentTurnDeferred = { resolve };
        this.pushUserMessage(text);
      });
    }
    return new Promise<void>((resolve) => {
      this.currentTurnDeferred = { resolve };
      void (async () => {
        const resolved = await resolveImageAttachments(attachments, this.deps.attachmentRoots ?? []);
        // A cancel that lands while the resolve above was still pending has
        // nothing live on `query` to interrupt (nothing was pushed yet), so
        // `cancel()` records it here instead. Without this check the push
        // below would still land on the queue and the SDK would process the
        // (should-have-been-canceled) message as an ordinary turn.
        if (this.cancelRequested) {
          this.deps.emit({ v: 1, type: 'turn-error', turnId: this.requireTurnId(), message: 'turn canceled' });
          this.deps.emit({ v: 1, type: 'state', state: 'idle' });
          this.settlePendingTurn();
          return;
        }
        const content = buildClaudeSdkUserContent(text, resolved);
        this.pushUserMessage(content);
      })();
    });
  }

  /** Every message this engine sends goes through here, so that its result can be told apart. */
  private pushUserMessage(content: SDKUserMessage['message']['content']): void {
    const uuid = randomUUID();
    this.turnMessageUuids.add(uuid);
    this.queue.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid });
  }

  /**
   * Compaction: reflect a change to the worker's auto-compaction toggle into
   * the live SDK session.
   *
   * Applied mid-session rather than at the next activation because probe
   * #1400 P1a measured `applyFlagSettings` actually taking effect: writing
   * `false` then reading back reported `false`, writing `true` reported
   * `true`, and construction in either state agreed. The local field is
   * updated first so a later reconstruction composes the current value even
   * if the live write fails.
   *
   * The write is best-effort: a failure here leaves the durable value (which
   * the server has already persisted) to take effect at the next activation,
   * which is strictly better than throwing into a UI toggle's callback.
   */
  setAutoCompaction(enabled: boolean): void {
    this.autoCompaction = enabled;
    if (this.dead) return;
    void this.query.applyFlagSettings({ autoCompactEnabled: enabled }).catch((err: unknown) => {
      console.warn(
        `[sdk-engine] failed to apply autoCompactEnabled=${enabled} to the live session; ` +
          `it will take effect at the next activation: ${errorMessage(err)}`,
      );
    });
  }

  /**
   * agent-surface.md Phase 3: apply a mid-run model / reasoning-effort /
   * context-window change to the LIVE SDK session (see
   * `Engine.setModelParams` for the full-state, never-a-delta contract).
   *
   * Both parameters apply live on this engine, measured against the pinned
   * SDK: `setModel` changes the model for subsequent responses in
   * streaming-input mode (which this engine uses), and `applyFlagSettings`
   * overrides a query-time `Options.effort` mid-session. Neither needs a
   * restart, so no caller has to model one.
   *
   * `contextWindowTokens` has nothing to apply HERE and is deliberately not
   * stored: this engine never passes a window into `query()` (the SDK owns
   * its own compaction), and the gauge's denominator is composed
   * server-side from the persisted row, which was written before this
   * command was sent. It is carried in the payload because the command is
   * full-state for both engines, not because this one drops it by oversight.
   *
   * Local state is updated FIRST, like {@link setAutoCompaction}, so a later
   * reconstruction composes the current values even if the live write fails.
   * Unlike that toggle this reports an honest `applied`, so both writes are
   * awaited before the event is emitted -- and `applied: false` never means
   * "not saved": the persisted row stays the truth and a later activation
   * reads the requested values from it.
   *
   * SERIALIZED per engine, which is all this method itself does: each call
   * is appended to {@link liveWritesChain}, and its work starts only once
   * the previous call's has SETTLED -- including a {@link setMcpServers} call
   * appended in between, since the two share one chain (see that field's doc
   * comment for why). Two commands arriving in quick
   * succession each run two awaited live writes, so without the chain they
   * can interleave -- `A.setModel`, `B.setModel`, `B.applyFlagSettings`,
   * `A.applyFlagSettings` -- leaving the live session on the EARLIER call's
   * effort. "The persisted row is the truth and the next activation
   * converges" does not rescue that: an idle-evicted or long-lived session
   * can run on stale LIVE values for hours before any activation re-reads
   * the row, and the stream would meanwhile report `applied: true` for the
   * update that LOST the race -- making this event's one job, honest
   * reporting, itself false. Ordering is pinned by the two ordering tests in
   * `sdk-engine.test.ts` ("applies two rapid changes in call order ..." and
   * its poisoning sibling).
   *
   * Each link emits its OWN event and swallows its OWN failure, so a failed
   * apply never poisons the chain for the calls behind it.
   *
   * {@link dispose} deliberately does NOT drain the chain: a link that runs
   * after the session is gone finds `this.dead` set inside
   * {@link applyModelParamsOnce} and reports `applied: false` without
   * touching the SDK -- the same answer a drain would have produced, with no
   * shutdown-ordering guarantee needed to reach it.
   */
  setModelParams(params: {
    model: string;
    reasoningEffort: string | null;
    contextWindowTokens: number | null;
  }): void {
    this.liveWritesChain = this.liveWritesChain
      .then(() => this.applyModelParamsOnce(params))
      .catch(() => {
        // `applyModelParamsOnce` handles its own failures, so reaching here
        // means something outside the live writes threw (an `emit` consumer,
        // say). Swallowed rather than left to propagate for one reason: a
        // rejected `liveWritesChain` rejects every link appended to it
        // afterwards WITHOUT running its body, which would silently drop
        // every later parameter change for the life of the engine.
      });
  }

  /**
   * One {@link setModelParams} call's work -- the body that method had
   * before it became a chain link, moved verbatim. The `this.dead` check
   * stays HERE, at execution time, which is what lets a chain outlive its
   * session safely (see {@link setModelParams} on why `dispose` need not
   * drain).
   */
  private async applyModelParamsOnce(
    params: Parameters<Engine['setModelParams']>[0],
  ): Promise<void> {
    // `EffortLevel` is a closed domain and the wire field is `string | null`
    // (one command shape serves both engines). The narrowing is sound
    // WITHOUT a re-check here for the same reason `SdkEngineDeps.effort`
    // needs none: the server's shared parameter validator has already
    // checked the value against the capability table's `acceptedValues`
    // before the command was written. `null` is preserved, not widened away
    // -- it is the value that CLEARS the flag layer below.
    const effortLevel = params.reasoningEffort as EffortLevel | null;
    this.deps.model = params.model;
    this.deps.effort = effortLevel ?? undefined;
    if (this.dead) {
      // No live session to write to. The durable value is already persisted
      // server-side and is read at the next activation, so this is "not
      // live", never "not saved".
      this.deps.emit({ v: 1, type: 'model-params-applied', applied: false });
      return;
    }
    try {
      await this.query.setModel(params.model);
      // `null`, NOT `undefined`: the SDK documents that `undefined` is
      // dropped by JSON serialization and has no effect, while `null`
      // clears the key from the flag layer and falls back to
      // lower-precedence sources. Translating "no override" to `undefined`
      // here would be a silent no-op that leaves a previously-set effort
      // in place.
      await this.query.applyFlagSettings({ effortLevel });
      this.deps.emit({ v: 1, type: 'model-params-applied', applied: true });
    } catch (err: unknown) {
      // A HALF-LANDED change reports `applied: false` here: `setModel`
      // above may have succeeded and only `applyFlagSettings` thrown, in
      // which case the live session now carries the new model but the old
      // effort. That is honest at this event's granularity, which is the
      // whole triple and not a per-parameter report -- the triple did not
      // land. It is also not a state worth unwinding: the persisted row
      // already holds the requested values, so the next activation
      // composes all of them and converges. Reporting `true` because one
      // half took would be the misleading answer.
      console.warn(
        `[sdk-engine] failed to apply model=${params.model} effortLevel=${String(effortLevel)} ` +
          `to the live session; the persisted values take effect at the next activation: ${errorMessage(err)}`,
      );
      this.deps.emit({ v: 1, type: 'model-params-applied', applied: false });
    }
  }

  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5
   * D-D "activation never waits"): reflect a newly-allowed set of `.mcp.json`
   * (Project scope) servers into the LIVE SDK session, or report that the
   * fallback (a restart-in-place, declared in the panel) is required.
   *
   * `pairs` is the FULL currently-allowed (name, hash) set, never a delta --
   * same contract as {@link setModelParams} and the `set-mcp-servers` wire
   * command's own doc comment. Architect ruling (B), 2026-09-21: this method
   * (and the wire command behind it) never carries a server config -- each
   * pair is resolved against {@link SdkEngineDeps.discoveredProjectMcpServers}
   * in {@link applyMcpServersOnce}, since the server never holds one.
   *
   * SERIALIZED on the SAME {@link liveWritesChain} {@link setModelParams}
   * uses, deliberately -- not a second, independent chain. Reusing the one
   * lock is what stops a live MCP-server add from running its awaited SDK
   * calls concurrently with (or interleaved with) an in-flight model/effort
   * change on the same engine; two independent chains would let both classes
   * of live write race each other exactly the way `setModelParams`'s own doc
   * comment describes for two of ITS OWN calls arriving in quick succession.
   * `claude-sdk`-only -- see the interface doc comment on
   * {@link ClaudeSdkEngine.setMcpServers}.
   */
  setMcpServers(pairs: Array<{ name: string; hash: string }>): void {
    this.liveWritesChain = this.liveWritesChain
      .then(() => this.applyMcpServersOnce(pairs))
      .catch(() => {
        // Same rationale as `setModelParams`'s own `.catch(() => {})`:
        // `applyMcpServersOnce` handles its own failures, so reaching here
        // means something outside the live write threw. Swallowed so a
        // rejected `liveWritesChain` never drops every later call (of
        // EITHER kind) appended to it.
      });
  }

  /**
   * One {@link setMcpServers} call's work. The `this.dead` check stays HERE,
   * at execution time, for the same reason {@link applyModelParamsOnce}'s
   * does -- it lets the shared chain outlive the session safely.
   *
   * Resolution: each pair is looked up in
   * {@link SdkEngineDeps.discoveredProjectMcpServers} by NAME, and admitted
   * only when the discovered entry's `hash` ALSO matches -- a name that is
   * not discovered at all (`errors[name] = 'not-discovered'`) and a name
   * whose hash no longer matches the discovered entry
   * (`errors[name] = 'hash-mismatch'`, the branch-swap case: the file changed
   * since discovery, so the approval no longer covers what is on disk) are
   * both reported rather than started. A pair that resolves is included in
   * the live `Query.setMcpServers` call; one that does not is simply absent
   * from it (not retried, not defaulted).
   */
  private async applyMcpServersOnce(pairs: Array<{ name: string; hash: string }>): Promise<void> {
    const resolutionErrors: Record<string, string> = {};
    const resolvedAllowed: Record<string, McpServerConfig> = {};
    for (const pair of pairs) {
      const discovered = this.deps.discoveredProjectMcpServers.get(pair.name);
      if (discovered === undefined) {
        resolutionErrors[pair.name] = 'not-discovered';
      } else if (discovered.hash !== pair.hash) {
        resolutionErrors[pair.name] = 'hash-mismatch';
      } else {
        resolvedAllowed[pair.name] = discovered.config;
      }
    }

    // §4.5 D-D: extend the containment detector's expected set BEFORE the
    // live SDK call, so a `system:init`/status update racing in from the SDK
    // while this call is in flight is never fatal'd for a name this call is
    // in the middle of legitimately adding -- or a name a PREVIOUS call (or
    // the initial activation-time set) added that this call is in the
    // middle of revoking (the SDK could still report the old name
    // mid-transition). Only names that actually RESOLVED are added to the
    // union -- a name that failed resolution was never going to be started,
    // so it must not widen the expected set. Snapshotted so a throw below
    // can restore exactly the pre-call state (see the `catch` block), since
    // a throw means the call never took effect.
    const previousNames = this.currentProjectMcpServerNames;
    const extendedNames = new Set(previousNames);
    for (const name of Object.keys(resolvedAllowed)) extendedNames.add(name);
    this.currentProjectMcpServerNames = extendedNames;

    if (this.dead) {
      // No live session to write to. The approval record (D-B) is already
      // the durable truth, so the consequence is purely "not live yet" --
      // the declared fallback is a restart-in-place, which will pick up the
      // durable value on its own `init`.
      this.deps.emit({ v: 1, type: 'mcp-servers-applied', applied: false, reason: 'restart-required' });
      return;
    }

    let result: McpSetServersResult;
    try {
      // ALWAYS the full reserved pair plus the resolved allowed set (premise
      // P-a, `probe-sdk-phase5-pr2-premises.ts`), regardless of whether
      // `resolvedAllowed` is empty -- omitting the reserved pair from a
      // `setMcpServers` call was never measured and must not be assumed
      // safe, and a call carrying ONLY the reserved pair (every requested
      // pair failed resolution) is still the measured-safe shape, never
      // skipped. The reserved pair's config/instance is the SAME one
      // `buildOptions()` constructed at activation -- see
      // {@link reservedMcpServers}'s own doc comment for why reusing it
      // (rather than building a fresh one here) is the measured-safe shape.
      result = await this.query.setMcpServers({
        'agent-console': this.reservedMcpServers['agent-console'],
        [COMPACT_TOOL_SERVER_NAME]: this.reservedMcpServers[COMPACT_TOOL_SERVER_NAME],
        ...resolvedAllowed,
      });
    } catch (err: unknown) {
      // The call never took effect, so the SDK's own live server set is
      // whatever it was BEFORE this call -- restore the snapshot rather than
      // keeping the optimistic extension above, or a name this call FAILED
      // to add/revoke would incorrectly keep reading as `'project'` scope
      // (or lose scope it never actually lost). This is the same
      // conservative-under-uncertainty choice for the INITIAL set as for a
      // previously live-added one, now that both live in one set: a throw
      // means the actual outcome is unknown, and restoring last-known-good
      // is safer than either optimistically dropping a name that may still
      // be live or optimistically keeping whatever the failed call attempted.
      this.currentProjectMcpServerNames = previousNames;
      console.warn(
        `[sdk-engine] setMcpServers threw while applying the live project-server set; the approval ` +
          `record stays the truth and a restart will pick it up: ${errorMessage(err)}`,
      );
      this.deps.emit({
        v: 1,
        type: 'mcp-servers-applied',
        applied: false,
        errors: { ...resolutionErrors, '*': errorMessage(err) },
      });
      return;
    }

    // The live call succeeded and is a FULL-STATE REPLACE (same contract as
    // `pairs` itself) -- so the live server-name set is REPLACED with
    // exactly this call's resolved names, not left as the union computed
    // above. A name allowed at ACTIVATION, or added by a PREVIOUS call, and
    // omitted from THIS one is no longer live in the SDK session either, and
    // must stop reading as `'project'` scope here too (the bug this
    // replace-not-union step exists to close, now for both origins of
    // membership at once).
    this.currentProjectMcpServerNames = new Set(Object.keys(resolvedAllowed));

    // `applied: true` describes whether the LIVE CALL was made and processed
    // -- not whether every server in it connected cleanly. A per-server
    // connection failure is reported via the discovered event's per-server
    // `status` below, not via this flag (mirrors `model-params-applied`'s own
    // "applied describes the write reaching the live session" contract).
    // `errors` merges the SDK's own per-server connection failures with the
    // resolution failures computed above; resolution errors are spread LAST
    // so they win on the (should-be-unreachable) case of a name appearing in
    // both -- the SDK never even saw a name that failed resolution, so a
    // resolution-level verdict is the more informative one to report.
    const errors = { ...result.errors, ...resolutionErrors };
    this.deps.emit({
      v: 1,
      type: 'mcp-servers-applied',
      applied: true,
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
    });

    // Form (c): the discovered event from a FRESH `mcpServerStatus()` read,
    // reflecting the just-applied set -- see `emitMcpServersDiscovered`'s doc
    // comment for the shared classification logic both this and
    // `handleSystemInit`'s form (b) use.
    let status: McpServerStatus[];
    try {
      status = await this.query.mcpServerStatus();
    } catch (err: unknown) {
      console.warn(
        `[sdk-engine] mcpServerStatus() failed after a live setMcpServers call; the panel will not see an ` +
          `updated reading until the next system:init: ${errorMessage(err)}`,
      );
      return;
    }
    this.emitMcpServersDiscovered(status);
  }

  cancel(): void {
    // Compaction: a `Compact` booked during the turn being canceled is
    // discarded. Cancel means "stop what you were doing", and the tool call
    // was part of what was being done.
    this.pendingCompactCommand = false;
    if (this.dead) return;
    // The silence timer stays armed: an idle CLI answers `interrupt()` with
    // nothing at all.
    this.cancelRequested = true;
    void this.query.interrupt().catch(() => {
      // Best-effort: the pending turn's eventual settlement happens via the
      // `result` message the interrupt triggers (or, on transport failure,
      // via the consumer loop's fatal path) -- nothing further to do here.
    });
  }

  /** Closes the underlying SDK query, which terminates its child `claude`
   * process -- otherwise it leaks when our own process exits (no OS
   * process-group magic guarantees the child dies with us). Marks the engine
   * dead BEFORE calling `close()`: `close()` causes `consumeLoop`'s `for
   * await` to end (a deliberate shutdown, not an unexpected one), and
   * `handleFatal`'s early-return guard on `this.dead` relies on this
   * ordering to distinguish that from the genuinely-unexpected clean-end
   * case `consumeLoop` guards against below. */
  dispose(): void {
    this.dead = true;
    this.pendingCompactCommand = false;
    this.clearSilenceTimer();
    try {
      this.query.close();
    } catch {
      // Already closed / never fully started -- nothing more to release.
    }
  }

  /**
   * Consumes the one live query's message stream for the engine's lifetime.
   *
   * Phase 2 carried a per-query generation counter here, because a handoff
   * reseed replaced the live query and made the old loop's stream end
   * cleanly -- indistinguishable, without the counter, from the process
   * having died. With handoff retired (#1401) there is exactly one query per
   * engine and nothing can supersede it, so the guard degenerates to the
   * Phase 1 shape: a clean end is always unexpected unless we caused it.
   */
  private async consumeLoop(activeQuery: Query): Promise<void> {
    try {
      for await (const message of activeQuery) {
        await this.handleMessage(message);
        if (this.dead) break;
      }
      // The `for await` loop exited WITHOUT throwing -- the SDK's message
      // stream ended cleanly. Outside of a deliberate `dispose()` (which
      // already set `this.dead = true` before triggering this), this is
      // unexpected: the child `claude` process exited, or the SDK ended the
      // stream, with no `result` message ever settling the pending turn.
      // Treat it exactly like the throwing case below -- `handleFatal`'s own
      // `if (this.dead) return;` guard makes this a no-op on the deliberate
      // `dispose()` path.
      this.handleFatal('SDK message stream ended unexpectedly');
    } catch (err) {
      // R1: the refused-resume path reaches here too -- the SDK's iterator
      // throws right after the error `result`. Reporting is idempotent, so
      // whichever arrives first wins and the other is a no-op; this arm
      // exists because a resume can be refused with no turn in flight at
      // all (nothing pushed a prompt), in which case there is no `result`
      // for `handleResult` to see.
      this.reportRefusedResume();
      this.handleFatal(`SDK transport error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleMessage(message: SDKMessage): Promise<void> {
    // Any message shows the CLI is still going.
    this.clearSilenceTimer();
    if (this.outputSinceIgnoredResult === false && isTurnOutput(message)) this.outputSinceIgnoredResult = true;
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') this.handleSystemInit(message);
        else if (message.subtype === 'compact_boundary') this.handleCompactBoundary(message);
        return;
      case 'stream_event':
        this.handleStreamEvent(message.event);
        return;
      case 'assistant':
        this.handleAssistantMessage(message.message);
        return;
      case 'user':
        this.handleUserMessage(message.message);
        return;
      case 'result':
        await this.handleResult(message);
        return;
      /**
       * Finding #2 (#1572): `/clear` (and plan-mode exit / fresh-session
       * flows) is honoured by the SDK -- it emits this TOP-LEVEL message
       * type (not a `system` subtype), resetting the SDK's OWN conversation
       * state. Our persisted transcript has no matching reset, so the SDK's
       * memory would silently diverge from what the console displays with
       * nothing declared -- which is exactly why `/clear` is deliberately
       * excluded from `EMBEDDED_AGENT_SLASH_COMMANDS` (never offered by
       * completion). This engine forwards ANY text unconditionally, so a
       * user can still type `/clear` -- this case makes the consequence
       * visible (a `turn-error`) instead of silent.
       */
      case 'conversation_reset':
        this.deps.emit({
          v: 1,
          type: 'turn-error',
          turnId: this.requireTurnId(),
          message: "SDK conversation was reset; the transcript above is no longer the model's memory",
        });
        return;
      default:
        // Every other SDKMessage type (rate_limit_event, hook/task/
        // notification/etc. system subtypes, ...) has no native counterpart
        // in Phase 1/2 -- ignored silently per Appendix A's coverage note.
        return;
    }
  }

  /** Emits the one `credential-source` event of this subprocess's life. */
  private async reportCredentialSource(message: SystemInitMessage): Promise<void> {
    const fromInit = {
      apiKeySource: message.apiKeySource.slice(0, CREDENTIAL_SOURCE_FIELD_MAX_LENGTH),
      claudeCodeVersion: message.claude_code_version.slice(0, CREDENTIAL_SOURCE_FIELD_MAX_LENGTH),
    };
    let account: ReturnType<typeof pickAccountFields> & { accountInfo: 'ok' | 'unavailable' };
    try {
      const info = await accountInfoWithin(this.query, this.deps.accountInfoTimeoutMs ?? ACCOUNT_INFO_TIMEOUT_MS);
      account = { accountInfo: 'ok', ...pickAccountFields(info) };
    } catch (err) {
      console.warn(`accountInfo unavailable: ${accountInfoFailureKind(err)}`);
      account = { accountInfo: 'unavailable' };
    }
    this.deps.emit({ v: 1, type: 'credential-source', ...fromInit, ...account });
  }

  /**
   * `sdk-session-id` is emitted on every occurrence of this message (it
   * recurs across turns on the same live session, AND on the successor
   * session id, should one ever be re-established -- last-write-wins is the
   * contract; see
   * packages/shared/src/types/embedded-agent.ts's doc comment on the event).
   * Pin 2 (S5, #1333 AC) containment ALSO runs here, live, on every
   * occurrence -- not only in a unit test -- per the Architect's ruling: a
   * session holding tools we intended to deny must be terminated, not merely
   * flagged. Because system:init cannot arrive before the first prompt is in
   * flight (the same finding that decouples `ready`), this check necessarily
   * runs CONCURRENT WITH the first turn: a violating session may have
   * already started (or even completed) processing before the fatal-
   * terminate below fires. This is an accepted residual -- a few hundred ms
   * of the forbidden tool being nominally "available" before we notice and
   * kill the session -- not a design gap.
   */
  private handleSystemInit(message: SystemInitMessage): void {
    // R1: the positive half of the resume detector. Recorded BEFORE the
    // emit so no early return below can leave it unset on a session that
    // demonstrably started.
    const isFirstInit = !this.sawSystemInit;
    this.sawSystemInit = true;
    this.deps.emit({ v: 1, type: 'sdk-session-id', sdkSessionId: message.session_id });

    // Once per subprocess (init recurs every turn). Detached: a slow or
    // failing `accountInfo()` must never delay or fail the turn. Started before
    // the containment checks below so a fatal does not close the query first.
    if (isFirstInit) {
      this.reportCredentialSource(message).catch(() => {
        // Fixed text: no error that passes through here is safe to quote.
        console.warn('[sdk-engine] could not report the credential source');
      });
    }

    // Account-level MCP connectors are NOT governed by this containment
    // check (docs/design/embedded-agent-sdk-engine.md §4.1) -- only the
    // SDK's own withheld BUILTIN tools (WebFetch/WebSearch/Task) are.
    const reportedNonMcp = message.tools.filter((name) => !name.startsWith('mcp__'));

    // Observability for the measured drop noted in buildOptions()'s
    // `tools:` comment: logged only when this session actually requested
    // `TodoWrite`, so a future dogfood run's stderr surfaces for free whether
    // the pinned SDK has started reporting it back -- no dedicated probe
    // script needed to notice a change here.
    //
    // Must use console.warn, never console.info/console.log: this
    // subprocess's stdout is the NDJSON wire-protocol channel (see
    // main.ts's header comment), and console.info/console.log write there.
    // console.warn/console.error correctly route to stderr.
    if (this.allowedToolNames.has('TodoWrite')) {
      console.warn(`[sdk-engine] system:init tool catalog (TodoWrite requested): ${reportedNonMcp.join(', ')}`);
    }

    const leaked = reportedNonMcp.filter((name) => !this.allowedToolNames.has(name));
    if (leaked.length > 0) {
      this.handleFatal(
        `SDK session reported disallowed tool(s) outside the containment allowlist: ${leaked.join(', ')}`,
      );
    }

    // epic #1636 Phase 5 PR-2 (§4.5 D-E "the detector is the wall"): the MCP
    // containment check. Emitted BEFORE the fatal decision below, so the
    // panel sees what the SDK actually reported even on a session that is
    // about to be terminated.
    this.emitMcpServersDiscovered(message.mcp_servers);

    // Two DISTINCT name spaces, never merged into one Set (Architect finding,
    // 2026-09-21, security fix on top of PR-2's original wall -- see
    // `classifyMcpServerScope`'s own doc comment for the collision this
    // avoids): `message.tools`'s `mcp__<slug>__<toolname>` entries carry the
    // CLI's ALREADY-SLUGIFIED form (the `'tool'` channel), while
    // `message.mcp_servers[].name` carries the CLI's RAW declared name (the
    // `'raw'` channel). Classifying each on its own channel, rather than
    // slugifying both sides uniformly, is what keeps a raw-name comparison
    // exact and unambiguous.
    const mcpToolServerNames = new Set<string>();
    for (const name of message.tools) {
      const server = mcpServerOf(name);
      if (server !== null) mcpToolServerNames.add(server);
    }
    const rawMcpServerNames = new Set(message.mcp_servers.map((s) => s.name));
    const unexpectedMcpNames = [
      ...[...mcpToolServerNames].filter((name) => !this.isExpectedMcpServerName(name, 'tool')),
      ...[...rawMcpServerNames].filter((name) => !this.isExpectedMcpServerName(name, 'raw')),
    ];
    if (unexpectedMcpNames.length > 0) {
      const unavailableHint = this.deps.expectedMcpServerNames.unavailable
        ? ' -- note: the CLI\'s own ~/.claude.json could not be read at activation, so a legitimate ' +
          'user/local-scope server may have been misclassified as unexpected here'
        : '';
      this.handleFatal(
        `SDK session reported an MCP server outside the expected set: ${unexpectedMcpNames.join(', ')}${unavailableHint}`,
      );
    }
  }

  /**
   * §4.5 D-E's expected-name union, over the LITERAL name space (the
   * reserved pair, `.mcp.json` entries, and `~/.claude.json` entries all use
   * the name as-declared) plus the connector class, which is recognized via
   * `isAccountConnector`'s own slugify-then-prefix-test normalization
   * (`mcp-names.ts`) rather than a literal-name lookup -- `system:init`
   * reports the SAME four connectors as a human-readable label
   * ("claude.ai Google Drive") in `mcp_servers[].name` and as an
   * already-slugified tool-name prefix in `tools` (`mcp__claude_ai_Google_
   * Drive__*`), and only the slugify normalization matches both spellings.
   * Returns `null` for a name matching none of the five -- a containment
   * violation, which {@link handleSystemInit} handles separately by folding
   * it into `unexpectedMcpNames` rather than reading `null` back out of this
   * method's return value at that call site.
   *
   * **`channel` selects the comparison rule, and the two rules are NOT
   * interchangeable** (Architect finding, 2026-09-21, security fix on top of
   * PR-2's original wall, refining a prior all-slugify version of this
   * method that a follow-up review found unsound). `system:init` reports an
   * MCP server's name in TWO forms depending on which field is read:
   *
   * - `channel: 'raw'` -- for `message.mcp_servers[].name` and
   *   `mcpServerStatus()`'s own `.name`, both of which carry the CLI's RAW,
   *   un-mangled declared name. Every candidate known name is compared
   *   against `name` by EXACT STRING EQUALITY, on both sides unmodified.
   *   Exact equality can never conflate two distinct declared names, so this
   *   channel is unambiguous: a session reporting a raw name that is not
   *   BYTE-IDENTICAL to an expected raw name is genuinely unexpected.
   * - `channel: 'tool'` -- for names extracted from `message.tools`'s
   *   `mcp__<slug>__<toolname>` entries (via `mcpServerOf` in
   *   {@link handleSystemInit}), which the CLI itself has ALREADY slugified
   *   before this process ever sees them -- there is no raw form to recover
   *   here. **The CLI's own slugification and our {@link slugifyMcpServerName}
   *   are NOT the same alphabet** (Architect finding, 2026-09-21, fixing a
   *   production-bricking regression the prior version of this comment
   *   introduced): measured against 82 recorded real tool-name occurrences in
   *   this repository's own probe transcripts/fixtures, the CLI slugifies
   *   `.` and spaces to `_` but leaves `-` UNTOUCHED (`mcp__agent-console__`,
   *   `mcp__chrome-devtools__`), while our own
   *   {@link slugifyMcpServerName} collapses `-` to `_` as well
   *   (`slugifyMcpServerName('agent-console') === 'agent_console'`). A
   *   one-sided comparison (`slugifyMcpServerName(known) === name`) therefore
   *   FATALS every real activation that reports the reserved `agent-console`
   *   server's own tools, because `'agent_console' !== 'agent-console'`. The
   *   only way to compare correctly is to run `name` through
   *   {@link slugifyMcpServerName} too, landing BOTH sides in our own
   *   canonical alphabet -- never compare our slugified known-name against
   *   the CLI's raw/differently-slugified extracted name directly. Do not
   *   "simplify" this back to a one-sided comparison.
   *
   * **The `'tool'` channel's ambiguity is inherent to the CLI, not
   * introduced by this comparison.** Two DISTINCT raw server names can
   * slugify to the identical string -- `my server` (space) and `my.server`
   * (dot) both become `my_server` -- and the CLI emits the SAME
   * `mcp__my_server__` tool-name prefix for either one. A `'tool'`-channel
   * classification can therefore only ever narrow to "some server with this
   * slug is expected," never disambiguate WHICH raw name actually produced
   * it. This is exactly why {@link handleSystemInit}'s wall check classifies
   * `message.mcp_servers[].name` on `'raw'`, never `'tool'`: an
   * attacker-controlled server literally named `my server` must never be
   * accepted merely because a DIFFERENT, legitimately-allowed `my.server`
   * happens to share its slug. On the `'raw'` channel this collision cannot
   * happen at all -- exact string equality is unambiguous by construction.
   *
   * The connector class (`isAccountConnector`) is checked identically on
   * both channels -- it does its own internal slugify-then-prefix-test
   * normalization (see `mcp-names.ts`), and slugifying an already-slugified
   * `'tool'`-channel `name` again is idempotent, so passing either channel's
   * `name` straight through is safe.
   *
   * This function's RETURN VALUE (the scope label) is the only thing shared
   * with {@link emitMcpServersDiscovered} -- the RAW `entry.name` callers
   * pass in and store alongside that label is never touched here, so the
   * panel keeps reporting exactly the name the SDK reported, unslugified.
   */
  private classifyMcpServerScope(name: string, channel: 'raw' | 'tool'): McpServerDiscoveredScope | null {
    const matchesKnown = (known: string): boolean =>
      channel === 'raw' ? name === known : slugifyMcpServerName(known) === slugifyMcpServerName(name);

    if (matchesKnown('agent-console') || matchesKnown(COMPACT_TOOL_SERVER_NAME)) {
      return 'reserved';
    }
    // `'project'` scope is keyed on what the SDK session CURRENTLY holds
    // live ({@link currentProjectMcpServerNames}, the single unified set --
    // see its own doc comment for why this is one mutable set rather than an
    // immutable initial check plus a separate add-only one) -- deliberately
    // NOT `deps.discoveredProjectMcpServers`'s full key set. A `.mcp.json`
    // entry that discovery found but that is only `pending` (not yet
    // allowed, never started) must still trip the wall if it somehow shows
    // up in `system:init`/`mcpServerStatus()`: being DISCOVERED is not being
    // PERMITTED, and this containment check exists to catch exactly that gap
    // between the two. Equally, a name that WAS live -- at activation or via
    // a later `setMcpServers` call -- but has since been REVOKED by a
    // full-state-replace call omitting it must stop matching here too; that
    // is exactly what keeping this set in sync with the SDK's own live state
    // (rather than checking the immutable activation-time map directly)
    // achieves.
    if ([...this.currentProjectMcpServerNames].some(matchesKnown)) {
      return 'project';
    }
    // Fail-closed (§4.5 D-E): `unavailable` means the CLI's own
    // ~/.claude.json could not be read for this purpose, so `userLocal` is
    // treated as EMPTY regardless of its actual (possibly stale, possibly
    // never-populated) contents -- a user/local-scope server then reads as
    // unexpected rather than silently narrowing the detector's tolerance.
    if (
      !this.deps.expectedMcpServerNames.unavailable &&
      [...this.deps.expectedMcpServerNames.userLocal].some(matchesKnown)
    ) {
      // `expectedMcpServerNames.userLocal` combines BOTH the CLI's
      // User-scope and Local-scope name sets into one (see that field's own
      // doc comment on `SdkEngineDeps`) -- a name found here is reported as
      // `'user'`, a documented simplification, never `'local'`.
      return 'user';
    }
    if (isAccountConnector(name)) return 'connector';
    return null;
  }

  /** Whether `name` matches ANY of §4.5 D-E's expected classes -- the wall's
   * pass condition. See {@link classifyMcpServerScope} for the classes and
   * what `channel` selects. */
  private isExpectedMcpServerName(name: string, channel: 'raw' | 'tool'): boolean {
    return this.classifyMcpServerScope(name, channel) !== null;
  }

  /**
   * Emits an `mcp-servers-discovered` event classifying every entry in
   * `entries` by §4.5 D-E's scope union, shared by `handleSystemInit`'s form
   * (b) (every occurrence of `system:init`, reporting `message.mcp_servers`)
   * and `applyMcpServersOnce`'s form (c) (a fresh `mcpServerStatus()` read
   * after a live `setMcpServers` call).
   *
   * An entry whose name matches none of the five scopes -- the containment
   * violation `handleSystemInit`'s own fatal check reacts to separately -- is
   * OMITTED from the emitted array rather than reported with some
   * placeholder scope: the wire schema's `scope` picklist has no "unknown"
   * member (see `EmbeddedAgentEvent`'s doc comment on this event), and
   * fabricating one of the five real values for a name that matched none of
   * them would misreport it. The `fatal` event this drives towards already
   * names the anomaly in its own message text.
   *
   * `hash`/`decision` are deliberately left unset here for every entry, even
   * `'project'`-scope ones: the FIRST discovered-event emission
   * (`main.ts`'s init-arm form (a), emitted once per activation from
   * discovery, before this engine's `query()` is even constructed) already
   * carries the authoritative `hash`/`decision` pair for every project
   * entry. This site's job is reporting what `system:init`/`mcpServerStatus()`
   * ACTUALLY says -- primarily `status` -- not re-deriving a hash this class
   * has no reason to recompute.
   *
   * `entries` is always `message.mcp_servers[]` or `mcpServerStatus()`'s
   * output -- never tool-derived -- so every entry is classified on the
   * `'raw'` channel; see {@link classifyMcpServerScope}'s doc comment for why
   * that channel, not `'tool'`, is the one whose exact-match comparison is
   * safe for a name this method reports verbatim to the panel.
   */
  private emitMcpServersDiscovered(entries: Array<{ name: string; status: string }>): void {
    const servers = entries.reduce<
      Array<{ name: string; scope: McpServerDiscoveredScope; status: string }>
    >((acc, entry) => {
      const scope = this.classifyMcpServerScope(entry.name, 'raw');
      if (scope !== null) acc.push({ name: entry.name, scope, status: entry.status });
      return acc;
    }, []);
    this.deps.emit({ v: 1, type: 'mcp-servers-discovered', servers });
  }

  /**
   * Compaction: the SDK compacted its own conversation. Buffered rather than
   * emitted here -- see `pendingCompactBoundary` for why both this and the
   * `PostCompact` hook's summary have to land before the marker goes out.
   */
  private handleCompactBoundary(message: CompactBoundaryMessage): void {
    this.pendingCompactBoundary = message.compact_metadata;
  }

  /**
   * Emits the compaction boundary marker, if one is buffered. Called at the
   * turn's terminal `result`, the first point at which both the boundary and
   * the hook's summary have definitely arrived.
   *
   * `post_tokens` is optional on the SDK's own metadata, so the marker
   * carries the pair only when both numbers are real -- a compaction that
   * cannot report its severity renders the plain marker rather than a
   * fabricated number (see the event's doc comment in shared).
   *
   * `coverage` is derived from `preserved_messages` / `preserved_segment`:
   * the SDK's own doc comment on both fields states they are "Unset when
   * compaction summarizes everything (no messagesToKeep)", so either one
   * present means some messages were kept rather than summarised (partial),
   * and both absent means the SDK summarised the whole conversation (full).
   * Unlike `preTokens`/`postTokens`, this is always known here -- the SDK
   * always states it in `compact_metadata` -- so it is never optional-spread.
   *
   * THIRD-PARTY PREMISE, NOT OUR OWN: the fall-to-`'full'` direction below
   * rests entirely on a documented absence-semantics claim about the
   * currently pinned SDK version's behaviour, not on anything this codebase
   * controls. If a future SDK version stops setting `preserved_messages` /
   * `preserved_segment` for a partial compaction, renames them, or reverses
   * what their presence means, this derivation would misreport a genuine
   * partial compaction as `'full'` -- silently reintroducing the exact
   * totality overclaim this field exists to remove. Falling the OTHER way
   * (mapping an unrecognised shape to `undefined`, i.e. unknown) would be
   * safe, because the seed builder and the transcript label already treat
   * `undefined` neutrally; only the fall-to-`'full'` direction is dangerous.
   * RE-VERIFY THIS on every SDK version bump: confirm `preserved_messages` /
   * `preserved_segment` are still the fields the SDK sets, and still mean
   * what this comment says they mean, before trusting this derivation again.
   */
  private flushCompactionBoundary(): void {
    const metadata = this.pendingCompactBoundary;
    const summary = this.pendingCompactSummary;
    this.pendingCompactBoundary = null;
    this.pendingCompactSummary = null;
    if (!metadata) return;

    const isPartial = metadata.preserved_messages !== undefined || metadata.preserved_segment !== undefined;

    this.deps.emit({
      v: 1,
      type: 'context-compacted',
      source: metadata.trigger,
      ...(summary !== null ? { summary } : {}),
      ...(metadata.post_tokens !== undefined
        ? { preTokens: metadata.pre_tokens, postTokens: metadata.post_tokens }
        : {}),
      coverage: isPartial ? 'partial' : 'full',
    });
  }

  private handleStreamEvent(event: StreamEvent): void {
    if (event.type === 'content_block_delta') {
      const { delta } = event;
      if (delta.type === 'text_delta') {
        this.iterationText += delta.text;
        this.sawTextDelta = true;
        this.deps.emit({ v: 1, type: 'assistant-delta', turnId: this.requireTurnId(), text: delta.text });
      } else if (delta.type === 'thinking_delta') {
        this.deps.emit({
          v: 1,
          type: 'assistant-thinking-delta',
          turnId: this.requireTurnId(),
          text: delta.thinking,
        });
      }
      // input_json_delta (partial tool-call-argument JSON) and other delta
      // kinds: no native counterpart -- ignored.
      return;
    }
    if (event.type === 'message_stop') {
      this.emitAssistantMessage();
      return;
    }
    // message_start, content_block_start, content_block_stop, message_delta:
    // no mapping needed.
  }

  /** Emits the completed iteration's assistant-message at `message_stop`.
   * Tool calls are NOT buffered here -- they
   * are emitted immediately as they are observed, in `handleAssistantMessage`
   * below. (A prior version of this engine buffered `tool_use` blocks and
   * flushed them here, after the assistant-message emit, to match the native
   * engine's emission order. A live run found the SDK's own `tool_result`
   * echo can arrive on the wire BEFORE the buffered `tool-call` it belongs
   * to -- e.g. for a fast tool like Glob -- producing an unknown-callId
   * `tool-result` client-side. See `handleAssistantMessage`'s doc comment and
   * docs/design/embedded-agent-sdk-engine.md Appendix A's `tool-call` row
   * correction trail for the full account.) */
  private emitAssistantMessage(): void {
    const turnId = this.requireTurnId();
    // Always emit the assistant message, even when the text is empty --
    // matches the native engine's "always emit" contract (e.g. a
    // tool-only response with no text still needs this event).
    this.deps.emit({ v: 1, type: 'assistant-message', turnId, text: this.iterationText });
    this.iterationText = '';
  }

  /**
   * The ABNORMAL counterpart to {@link emitAssistantMessage}: the turn ended
   * (a `result`, or the stream/process dying outright) while
   * `iterationText` still held un-flushed text, i.e. `message_stop` never
   * arrived for the content block(s) a real `content_block_delta` stream
   * had already produced. Without this, that text is silently
   * discarded and the turn is reported as having ended normally -- exactly
   * the bug this Issue was filed for.
   *
   * No-op when `iterationText` is empty (the overwhelmingly common case: a
   * turn that completed its `message_stop` normally, or one that never
   * streamed any text at all), so calling this unconditionally from both
   * `handleResult` and `handleFatal` is safe and costs nothing on the
   * normal path.
   *
   * Emits the partial `assistant-message` (so the transcript shows what was
   * actually generated, rather than nothing) and logs one `warn` carrying
   * the originating `result` message's own diagnostic fields (`subtype` /
   * `num_turns` / `is_error`) when one is available -- the evidence a
   * future recurrence needs. `message` is omitted on the EOF path
   * (`handleFatal`, no SDK `result` was ever observed for this turn).
   *
   * Returns the dangling character count (0 = nothing flushed) rather than
   * emitting a `turn-error` itself: the caller composes the turn's single
   * `turn-error`, folding this count into whatever ending it already
   * reports (a non-success subtype's own message, the plain success case,
   * or the EOF/fatal case) -- this method emitting a generic one of its
   * own would discard subtype-specific wording a non-dangling ending
   * already carries (the canceled-turn copy, the genuine-error diagnostic
   * preservation in `buildExecutionErrorMessage`).
   */
  private flushDanglingIterationText(reason: 'result' | 'fatal', message?: ResultMessage): number {
    if (this.iterationText.length === 0) return 0;
    const turnId = this.requireTurnId();
    const danglingChars = this.iterationText.length;
    this.deps.emit({ v: 1, type: 'assistant-message', turnId, text: this.iterationText });
    console.warn(
      `[sdk-engine] turn ended with ${danglingChars} chars of streamed text never closed by message_stop (${reason})`,
      message
        ? { subtype: message.subtype, num_turns: message.num_turns, is_error: message.is_error }
        : { reason },
    );
    this.iterationText = '';
    this.sawTextDelta = false;
    return danglingChars;
  }

  /** The fragment every `flushDanglingIterationText` caller folds into its
   * own `turn-error` message when dangling text was flushed for this same
   * ending -- shared by all three composition sites (`handleResult`'s
   * non-success branch appends it in parentheses to the subtype's own
   * message; its success branch and `handleFatal` build a dedicated
   * message naming the ending instead, with the same fragment) so the
   * wording is identical regardless of which one composed it. */
  private danglingTextNote(danglingChars: number): string {
    return `${danglingChars} chars of streamed text were not closed by message_stop`;
  }

  /**
   * `assistant` SDKMessages arrive one per COMPLETED content block (not one
   * per whole API response) -- text content blocks are ignored here since
   * the delta stream already emitted them.
   *
   * `tool_use` blocks are complete and fully-formed on this message (never a
   * partial/streaming form), so `tool-call` is emitted immediately here
   * rather than buffered until `message_stop` -- this may arrive before, or
   * for a fast tool even after, the iteration's own `assistant-message`
   * event.
   *
   * **That ordering is NOT a harmless nuance, and this comment used to say it
   * was.** The premise was that downstream consumers only render. Transcript
   * restore's replay is structural, not rendering: it rebuilds a
   * provider-shaped conversation and read the order as meaningful, so every
   * turn opening with a tool call failed reconstruction and fell to the
   * destructive reset. The reader now accepts any of the three interleavings
   * this race produces and folds them into one assistant turn. The emission
   * order here is deliberately unchanged -- it is what the row's own earlier
   * correction trail chose, and changing it would not repair a log already
   * written -- but a future consumer must not re-derive the retired premise
   * from this site. See `embedded-agent-sdk-engine.md` Appendix A's
   * `tool-call` row.
   *
   * Immediate emission is also the guard's flush trigger: any
   * `tool-result` that arrived earlier for this exact callId (queued by
   * `handleUserMessage` below because its `tool-call` had not been emitted
   * yet) is flushed right after.
   *
   * Finding #1 (#1572): BEFORE the `tool_use` loop, a fallback covers the
   * case where this message carries real text that never streamed as a
   * delta (`!this.sawTextDelta`) -- the synthetic-local-command-reply
   * shape. See `sawTextDelta`'s own doc comment for why the reset below is
   * unconditional and lives here rather than in `emitAssistantMessage`.
   */
  private handleAssistantMessage(message: AssistantMessagePayload): void {
    if (!this.sawTextDelta) {
      const text = message.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('');
      if (text.length > 0) {
        this.deps.emit({ v: 1, type: 'assistant-message', turnId: this.requireTurnId(), text });
      }
    }
    this.sawTextDelta = false;

    for (const block of message.content) {
      if (block.type === 'tool_use') {
        // No empty-callId guard needed here (contrast the `openai-api`
        // engine's `assignSyntheticToolCallIds`): non-optional by the SDK
        // type (`tool_use.id: string`); non-empty by the Messages API
        // contract, which every `tool_use` block honours, so unlike the
        // openai-api adapter there is no empty-id branch to normalise here.
        this.emitToolCall(block.id, block.name, block.input);
      }
    }
  }

  private emitToolCall(callId: string, name: string, args: unknown): void {
    this.deps.emit({ v: 1, type: 'tool-call', turnId: this.requireTurnId(), callId, name, args });
    this.emittedCallIds.add(callId);
    const queued = this.pendingToolResults.get(callId);
    if (!queued) return;
    this.pendingToolResults.delete(callId);
    for (const event of queued) this.deps.emit(event);
  }

  /**
   * SDK-synthesized tool-result echoes (and the post-interrupt marker, which
   * carries a bare `text` block that maps to nothing here -- the
   * accompanying `result` message is what surfaces as `turn-error`).
   *
   * A `tool_result` for a callId whose `tool-call` has already been emitted
   * (the common case) is emitted immediately, same as before. A `tool_result`
   * for a callId whose `tool-call` has NOT been emitted yet -- the ordering
   * race this method's doc-comment neighbor exists to guard against -- is
   * held in `pendingToolResults` instead of emitted, and flushed by
   * `emitToolCall` the moment that callId's `tool-call` does go out. Any
   * result still queued when the turn ends (`handleResult`) is emitted
   * anyway, with a loud warning, rather than silently dropped.
   */
  private handleUserMessage(message: UserMessagePayload): void {
    const { content } = message;
    if (typeof content === 'string') return;
    for (const block of content) {
      if (block.type === 'tool_result') {
        const resultText =
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
        const event: ToolResultEvent = {
          v: 1,
          type: 'tool-result',
          turnId: this.requireTurnId(),
          callId: block.tool_use_id,
          ok: block.is_error !== true,
          result: resultText,
        };
        if (this.emittedCallIds.has(block.tool_use_id)) {
          this.deps.emit(event);
        } else {
          const queue = this.pendingToolResults.get(block.tool_use_id) ?? [];
          queue.push(event);
          this.pendingToolResults.set(block.tool_use_id, queue);
        }
      }
    }
  }

  /**
   * Whether a `result` ends something other than the pending turn: it names a
   * message this turn did not send, or it names none and comes from a
   * background task while no cancel was asked for.
   */
  private isAnothersResult(message: ResultMessage): boolean {
    if (this.currentTurnDeferred === null) return false;
    const uuid = 'user_message_uuid' in message ? message.user_message_uuid : undefined;
    if (typeof uuid === 'string') return !this.turnMessageUuids.has(uuid);
    return message.origin?.kind === 'task-notification' && !this.cancelRequested;
  }

  private armSilenceTimer(): void {
    this.clearSilenceTimer();
    this.outputSinceIgnoredResult ??= false;
    this.silenceTimer = setTimeout(
      () => this.giveUpOnSilentTurn(),
      this.deps.silenceTimeoutMs ?? IGNORED_RESULT_SILENCE_MS,
    );
    this.silenceTimer.unref?.();
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer === null) return;
    clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private giveUpOnSilentTurn(): void {
    this.silenceTimer = null;
    console.warn('[sdk-engine] the CLI sent nothing after an ignored result; ending the waiting turn');
    if (this.outputSinceIgnoredResult !== true) {
      this.deps.emit({
        v: 1,
        type: 'turn-error',
        turnId: this.requireTurnId(),
        message: 'The agent did not answer this message. Send it again.',
      });
    }
    this.deps.emit({ v: 1, type: 'state', state: 'idle' });
    this.settlePendingTurn();
  }

  /** The turn's terminal signal: success emits no `turn-error` (matches
   * native) UNLESS dangling text was flushed below; every error subtype
   * maps to a labeled `turn-error` message, with the dangling-text note
   * folded in when there is one. Any `tool-result` still queued at this
   * point never saw its `tool-call` arrive during the turn -- a
   * genuinely pathological case -- and is flushed here anyway (loudly
   * logged) rather than dropped. Then: flushes any dangling iteration
   * text, flushes any compaction boundary observed during the turn, polls
   * context usage (S1), and -- unless a booked `Compact` is drained here,
   * which holds the turn open until that injected command's own result
   * arrives -- composes and emits the turn's single `turn-error` (if any),
   * then `state: idle` and settles the pending turn. Another's result
   * ({@link isAnothersResult}) gets the flushes and the poll only. */
  private async handleResult(message: ResultMessage): Promise<void> {
    const turnId = this.requireTurnId();
    // Judged on arrival: a cancel during the poll below is for a later result.
    const anothers = this.isAnothersResult(message);
    this.flushOrphanedToolResults(turnId);

    // A `result` arrived (this method was reached at all) but `message_stop`
    // never did for some trailing content block -- the SDK ended the turn
    // without ever closing out text the delta stream had already produced.
    // Flushed FIRST, before the usage poll: if that poll goes on to exhaust
    // its H2 retries and call `handleFatal`, this turn's own `result`
    // (subtype / num_turns / is_error) is what the flush's `warn` log
    // should carry -- not `handleFatal`'s generic EOF label, which is what
    // a flush deferred until after the poll would have produced (iterationText
    // would already be empty by the time `handleFatal` ran its own
    // no-message flush, so nothing would be lost, but the diagnostic would
    // be weaker).
    const dangling = this.flushDanglingIterationText('result', message);

    // Emitted BEFORE the usage poll so the transcript reads in causal order:
    // the boundary marker, then the reading that reflects the post-compaction
    // size. The poll's own tripwire also consults `pendingCompactBoundary`,
    // which is why the flush cannot simply move to the end of this method --
    // see `checkForMaterialDrop`.
    const compacted = this.pendingCompactBoundary !== null;
    this.flushCompactionBoundary();

    await this.pollContextUsage({ compacted });
    if (this.dead) {
      // pollContextUsage's H2-exhaustion path already emitted `fatal` and
      // disposed the query -- do not also compose/emit a spurious
      // turn-error/state:idle on top of it. The dangling text above (if
      // any) was already flushed as an assistant-message; no turn-error
      // for THIS ending is composed at all, matching the EOF/fatal path's
      // own "no result to classify" shape.
      return;
    }
    if (anothers) {
      if (message.subtype !== 'success' || message.is_error || dangling > 0) {
        console.warn(
          `[sdk-engine] ignored another's result: subtype=${message.subtype} is_error=${message.is_error} danglingChars=${dangling}`,
        );
      }
      this.armSilenceTimer();
      return;
    }
    // Composes the turn's single `turn-error`, folding the dangling-text
    // note (if any) into whatever ending this result already reports,
    // rather than a dangling flush picking its own generic wording that
    // would discard the subtype-specific copy below (the canceled-turn
    // message, the genuine-error diagnostic preservation).
    if (message.subtype !== 'success') {
      // R1: a refused resume surfaces here first, as a non-success result,
      // and is distinguished from every other non-success result
      // structurally -- see `reportRefusedResume`.
      const refusedResume = this.reportRefusedResume();
      const base = refusedResume ?? this.buildTurnErrorMessage(message);
      this.deps.emit({
        v: 1,
        type: 'turn-error',
        turnId,
        message: dangling > 0 ? `${base} (${this.danglingTextNote(dangling)})` : base,
      });
    } else if (dangling > 0) {
      this.deps.emit({
        v: 1,
        type: 'turn-error',
        turnId,
        message: `turn ended without a completed assistant message (success, ${this.danglingTextNote(dangling)})`,
      });
    }
    // Compaction: a `Compact` booked during this turn runs as PART of it --
    // the turn is not over until the injected `/compact` reaches its own
    // terminal `result`. Deferring `idle`/settle here is what turns the
    // attribution contract below into a structural guarantee rather than an
    // assumption: `main.ts` keeps `turnActive` set for as long as `runTurn`
    // is unsettled, so no `user-message` can start a turn that would reassign
    // `currentTurnId` out from under the injected one. This mirrors the
    // openai-api engine, where `runUserTurn` and
    // `settleCompactionAtTurnBoundary` are one promise for the same reason --
    // the asymmetry this replaces was an omission, not a decision. On the
    // second pass (the `/compact`'s own result) the flag is already cleared,
    // so this falls through and settles exactly once.
    if (this.pendingCompactCommand && this.drainPendingCompactCommand()) {
      return; // turn held open; the /compact's own result settles it
    }
    this.deps.emit({ v: 1, type: 'state', state: 'idle' });
    this.settlePendingTurn();
  }

  /**
   * Compaction: book a `/compact` for the end of the current turn. The
   * `Compact` tool's handler is this method's only caller -- public because
   * that handler is constructed outside the class (`createSdkCompactTool`),
   * and because "the tool's entry point" is a real part of this engine's
   * surface rather than an incidental internal.
   */
  reserveCompaction(): void {
    this.pendingCompactCommand = true;
  }

  /**
   * Compaction: send the `/compact` a `Compact` tool call booked during the
   * turn that just ended.
   *
   * Sent at the turn boundary, never mid-turn, for the same reason the
   * openai-api engine reserves rather than compacts: the tool call happens
   * inside a turn, and compaction must not interleave with one. The
   * reservation is discarded on cancel and on shutdown -- both go through
   * paths that clear it -- so "the user stopped what the agent was doing"
   * also stops the compaction the agent had booked while doing it.
   *
   * This pushes an ordinary user message onto the SDK's own input queue. It
   * deliberately does NOT go through `runTurn`, so no server-side
   * `user-message` echo is appended to the persisted transcript: that echo
   * exists to record a real human or API-caller message, and a synthetic
   * `/compact` is neither. A fake user row would misattribute the action.
   *
   * **The injected turn's events carry the RESERVING turn's `turnId`, by
   * decision -- and structurally, not by assumption.** `handleResult` defers
   * `state: idle` and the turn's settlement until this injected command
   * reaches its own terminal `result`, which keeps `main.ts`'s `turnActive`
   * set across the whole compaction. A `user-message` arriving mid-compaction
   * is therefore refused rather than started, so nothing can reassign
   * `currentTurnId` while these events are in flight. (Before that deferral
   * existed, the attribution below held only for as long as no one sent a
   * message during compaction -- and emitting `state: idle` first actively
   * invited exactly that.) Not going through `runTurn` means `currentTurnId`
   * is never reassigned, so everything the SDK emits in response to this `/compact`
   * -- deltas, the assistant message, the `result` -- is attributed to the
   * turn in which the agent called `Compact`. Read as a contract rather than
   * as a leftover: the compaction was requested during that turn, and its
   * acknowledgement belongs to it. On the client this appends to that turn's
   * assistant content, which is what a user sees as "I asked, and it
   * answered". This attribution is persisted in the transcript forever, so
   * it is wire semantics, not an implementation detail.
   *
   * **Why NOT mint a fresh turnId here** -- the change a future reader is
   * most likely to make, thinking the missing id is an oversight: a fresh id
   * would produce an assistant bubble belonging to no user message at all,
   * because the injected `/compact` deliberately has no `user-message` row
   * (see above). Trading a defensible attribution for an orphaned one is a
   * regression, not a fix. Pinned by a test.
   */
  private drainPendingCompactCommand(): boolean {
    if (!this.pendingCompactCommand) return false;
    this.pendingCompactCommand = false;
    // Nothing was queued, so nothing will produce the `result` the caller
    // would be waiting for -- report false so it settles the turn instead of
    // holding it open forever.
    if (this.dead) return false;
    this.pushUserMessage(COMPACT_SLASH_COMMAND);
    return true;
  }

  private flushOrphanedToolResults(turnId: string): void {
    if (this.pendingToolResults.size === 0) return;
    for (const [callId, events] of this.pendingToolResults) {
      console.warn(
        `[sdk-engine] tool-result for callId=${callId} arrived but its tool-call was never observed before turn end (turnId=${turnId}); emitting anyway`,
      );
      for (const event of events) this.deps.emit(event);
    }
    this.pendingToolResults.clear();
  }

  private buildTurnErrorMessage(message: ResultErrorMessage): string {
    switch (message.subtype) {
      case 'error_during_execution':
        return this.buildExecutionErrorMessage(message);
      case 'error_max_turns':
        return 'SDK turn ended: maximum turns reached';
      case 'error_max_budget_usd':
        return 'SDK turn ended: budget exceeded';
      case 'error_max_structured_output_retries':
        return 'SDK turn ended: structured-output retries exhausted';
    }
  }

  /**
   * `error_during_execution` is also the subtype `interrupt()` produces, and
   * a refused-resume (`reportRefusedResume`, checked before this is ever
   * called) is a THIRD cause sharing it. This method resolves the remaining
   * two -- cancel and a genuine execution failure -- rather than leaving
   * both to fall through to one raw, un-classified message (#1495).
   *
   * **This engine has no `TurnEnding` to route through.** `openai-api`'s
   * `agent-loop.ts` models `'completed' | 'error' | 'canceled'` and branches
   * downstream consumers (compaction settlement) on it; `SdkEngine` has no
   * equivalent, and `handleResult` sends every non-success subtype to
   * `turn-error` uniformly regardless of cause -- this engine's own
   * compaction bookkeeping already discards a pending reservation
   * synchronously inside `cancel()`, independent of how the later `result`
   * classifies. So "route to the same CANCELED semantics `openai-api`
   * already has" is realized here as parity AT THE OBSERVATION BOUNDARY:
   * the emitted event and copy match what `openai-api`'s own cancel path
   * emits (`agent-loop.ts`'s `emitTurnError(turnId, 'turn canceled')`),
   * not a shared internal ending value. **If this engine later grows an
   * ending consumer of its own** (e.g. a reservation mechanism that reaches
   * this arm), move this classification from copy-level to that consumer --
   * copy-level is correct only because no consumer exists today.
   *
   * PS8 (docs/design/embedded-agent-sdk-engine.md): `terminal_reason` is a
   * documented, typed SDK export (`TerminalReason`, `sdk.d.ts`) -- the
   * FIELD is a contract. The MAPPING this branch relies on -- a
   * user-initiated cancel produces `aborted_streaming`, and only a cancel
   * does, for every `error_during_execution` this engine can reach -- is an
   * OBSERVATION confirmed live against SDK `0.3.238` (2026-08-30), not a
   * promise in the SDK's own documentation. Re-verify alongside PS6 (which
   * shares this result subtype) on the next SDK bump.
   *
   * R5: an absent or unrecognized `terminal_reason` fails toward
   * genuine-error, never toward canceled -- misclassifying a real failure
   * as a cancel hides it behind a throwaway message; the reverse only words
   * a cancel badly, as R3's generic-error copy (never the raw diagnostic,
   * which stays server-log-only either way).
   */
  private buildExecutionErrorMessage(message: ResultErrorMessage): string {
    if (message.terminal_reason === 'aborted_streaming') {
      // R2: classified as canceled at the source, not re-worded -- parity
      // with the same literal copy `openai-api`'s `agent-loop.ts` emits for
      // its own `TurnEnding: 'canceled'` (`emitTurnError(turnId, 'turn
      // canceled')`).
      return 'turn canceled';
    }
    // R3: a genuine execution error gets friendly copy in the transcript;
    // the raw SDK diagnostic is never silently swallowed -- it is preserved
    // on a non-user channel (this subprocess's stderr, which the worker
    // service captures into the server log), the same split
    // `reportRefusedResume` already uses for its own failure channel.
    const raw = message.errors.join('; ') || 'execution error';
    console.warn(`[sdk-engine] turn ended in a genuine execution error: ${raw}`);
    return 'The turn ended in an error. See the server log for details.';
  }

  private requireTurnId(): string {
    return this.currentTurnId ?? '';
  }

  private settlePendingTurn(): void {
    this.clearSilenceTimer();
    this.turnMessageUuids.clear();
    if (this.currentTurnDeferred) {
      const { resolve } = this.currentTurnDeferred;
      this.currentTurnDeferred = null;
      resolve();
    }
  }

  /**
   * S1/H2: polls `getContextUsage()` with retry-with-settle. A THROW from
   * the call is the H2 race (or a genuine transport failure -- the two are
   * indistinguishable from here, which is why exhaustion is treated as
   * fatal rather than silently swallowed: a transport that never settles is
   * a wedged session, and the next turn would fail anyway). A RESOLVED but
   * unusable response (missing/non-finite `totalTokens`) is a different
   * failure mode -- skip-with-warn, not fatal, and not retried (the call
   * itself succeeded; retrying would not change a structurally-absent
   * field).
   */
  private async pollContextUsage(opts: { compacted?: boolean } = {}): Promise<void> {
    for (let attempt = 1; attempt <= CONTEXT_USAGE_MAX_ATTEMPTS; attempt++) {
      let response: SDKControlGetContextUsageResponse;
      try {
        response = await this.query.getContextUsage();
      } catch (err) {
        if (attempt === CONTEXT_USAGE_MAX_ATTEMPTS) {
          this.handleFatal(
            `SDK transport did not settle for getContextUsage() after ${CONTEXT_USAGE_MAX_ATTEMPTS} attempts (H2, docs/design/embedded-agent-sdk-engine.md §5): ${errorMessage(err)}`,
          );
          return;
        }
        await this.sleep(CONTEXT_USAGE_SETTLE_DELAY_MS);
        continue;
      }
      this.emitContextUsageIfUsable(response, opts.compacted === true);
      return;
    }
  }

  private emitContextUsageIfUsable(
    response: SDKControlGetContextUsageResponse,
    compacted: boolean,
  ): void {
    const totalTokens = response?.totalTokens;
    if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens)) {
      console.warn(
        '[sdk-engine] getContextUsage() resolved without a usable totalTokens field; skipping context-usage emit',
      );
      return;
    }
    this.checkForMaterialDrop(totalTokens, compacted);
    // Forwarded only when the SDK reported a non-empty string: the wire schema
    // rejects an empty `model`, and an `undefined` key would not survive NDJSON.
    const model = typeof response.model === 'string' && response.model.length > 0 ? response.model : undefined;
    this.deps.emit({
      v: 1,
      type: 'context-usage',
      promptTokens: totalTokens,
      estimated: false,
      ...(model !== undefined ? { model } : {}),
    });
    this.previousTotalTokens = totalTokens;
  }

  /**
   * S2's PS1 tripwire, made mode-aware. Four quadrants, and only two of them
   * warn:
   *
   * - toggle OFF, material drop, no boundary -> WARN. The original PS1
   *   violation: the SDK compacted despite `autoCompactEnabled: false`.
   * - toggle ON, material drop, boundary observed -> silent. This is the
   *   feature working; the boundary marker is what tells the user.
   * - toggle ON, material drop, NO boundary -> WARN. An unexplained
   *   shrinkage is a genuine anomaly regardless of mode, and this quadrant
   *   is the whole reason the tripwire is not simply deleted when the toggle
   *   is on.
   * - no material drop -> silent, in either mode.
   *
   * See `MATERIAL_DROP_RATIO` for why the ratio is configuration-relative
   * and why the boundary event, not this check, is the primary detector.
   */
  private checkForMaterialDrop(totalTokens: number, compacted: boolean): void {
    if (compacted) return;
    if (
      this.previousTotalTokens !== null &&
      totalTokens < this.previousTotalTokens * (1 - MATERIAL_DROP_RATIO)
    ) {
      console.warn(
        `[sdk-engine] PS1 tripwire: totalTokens dropped from ${this.previousTotalTokens} to ${totalTokens} ` +
          `(>${MATERIAL_DROP_RATIO * 100}% drop) with no accompanying compact_boundary ` +
          `(autoCompactEnabled=${this.autoCompaction}) -- see docs/design/embedded-agent-sdk-engine.md §5 PS1`,
      );
    }
  }

  /**
   * Reused by both the consumer-loop-crash path (transport/process failure)
   * and the Pin 2 containment violation: emits `fatal`, disposes the
   * underlying SDK query/subprocess, marks the engine dead so a LATER
   * `runTurn` fails loudly instead of hanging, and settles any pending turn
   * (resolve, not reject -- mirrors how a `turn-error` always still
   * resolves the caller's promise; the `fatal` event is what tells the
   * client something is actually wrong). Idempotent.
   */
  /**
   * Transcript Restore, R1: report a resume the SDK refused, if that is what
   * just happened. Returns the human-readable turn-error message when it
   * fired, or `null` when this is an ordinary failure.
   *
   * **The condition is causal, not textual.** `resume` was requested and no
   * `system:init` has EVER arrived on this query, so the session never
   * started. Neither of the two obvious alternatives works: the result
   * subtype is `error_during_execution`, which is also what an ordinary
   * `interrupt()` produces, and the SDK's error wording ("No conversation
   * found with session ID: ...") is undocumented CLI text free to change on
   * any bump. What separates a cancel from a refused resume is that a
   * cancel always has a `system:init` behind it -- a turn was running -- and
   * a refused resume never does.
   *
   * Rests on PS6 (docs/design/embedded-agent-sdk-engine.md §5), which is on
   * the SDK-bump re-verification list: if a future SDK emits a `system:init`
   * before failing a resume, this returns `null` for every refused resume
   * and the failure becomes silent. That is the dangerous direction, which
   * is why the premise is named rather than assumed.
   *
   * Emits at most once. The failure is observable from two places (the error
   * `result`, and the throw the iterator raises immediately after), and the
   * server acts on the event, so a second copy would drive a second recovery.
   */
  private reportRefusedResume(): string | null {
    const requested = this.deps.resume;
    if (requested === undefined || this.sawSystemInit || this.resumeFailureReported) return null;
    this.resumeFailureReported = true;
    this.deps.emit({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: requested, reason: 'refused' });
    return 'Could not resume the previous session; this worker is continuing with a fresh one. The conversation above is a record of what was said, not something this agent now remembers. Please send your message again.';
  }

  private handleFatal(message: string): void {
    if (this.dead) return;
    this.dead = true;
    // The EOF/transport-failure path never produced a `result` for this
    // turn to be flushed through `handleResult`, so any text the delta
    // stream had already produced before the stream died must be flushed
    // here instead -- otherwise it is lost outright on top of being
    // unreported. There is no result to classify, so (unlike
    // `handleResult`) this composes its own dedicated turn-error directly
    // rather than folding a note into an existing one.
    const dangling = this.flushDanglingIterationText('fatal');
    if (dangling > 0) {
      this.deps.emit({
        v: 1,
        type: 'turn-error',
        turnId: this.requireTurnId(),
        message: `turn ended without a completed assistant message (stream ended with no result, ${this.danglingTextNote(dangling)})`,
      });
    }
    this.deps.emit({ v: 1, type: 'fatal', message });
    this.dispose();
    this.settlePendingTurn();
  }
}
