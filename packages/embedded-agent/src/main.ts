/**
 * Embedded-agent subprocess entry point.
 *
 * Reads NDJSON commands on stdin (the first MUST be a valid `init`), emits
 * NDJSON events on stdout, and routes all diagnostics to stderr. The
 * command-dispatch core is the exported `runLoop`, with injectable factories so
 * it is testable without a real MCP server, provider, or filesystem; a thin
 * `import.meta.main` bootstrap wires the production implementations.
 */

import type { AgentDefinition, McpServerConfig, SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import {
  DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS,
  NdjsonLineSplitter,
  SDK_SESSION_PROBE_ARG,
  formatClaudeCodeVersionLine,
  type EmbeddedAgentEvent,
  type EmbeddedAgentServerOnlyEvent,
  type EmbeddedAgentSandboxConfig,
} from '@agent-console/shared';
import * as v from 'valibot';
import { EmbeddedAgentCommandSchema } from '@agent-console/shared';
import { discoverProjectAgents } from './agents-discovery.js';
import { AgentLoop } from './agent-loop.js';
import { buildUserMessageContent } from './attachment-content.js';
import {
  ClaudeCodeRefusalError,
  DECLARED_CLAUDE_CODE_VERSION,
  resolveClaudeCode,
  type ResolvedClaudeCode,
} from './claude-code-resolver.js';
import { COMPACT_TOOL_NAME, COMPACT_TOOL_UNSUPPORTED_RESULT } from './compact-tool.js';
import type { AnyEngine, ClaudeSdkEngine } from './engine-types.js';
import { loadCompactionPrompt } from './compaction-prompt.js';
import {
  applyArgSubstitution,
  discoverProjectMcpServers,
  readUserLocalMcpNames,
  type DiscoverProjectMcpServersResult,
} from './mcp-discovery.js';
import { McpToolClient, type ToolExecutor } from './mcp.js';
import { OpenAIChatAdapter } from './providers/openai-chat-adapter.js';
import { createOutboundFetch } from './outbound-tls.js';
import type { ChatMessage, ProviderAdapter, ToolDefinition } from './providers/types.js';
import { SdkEngine, type SdkEngineDeps } from './sdk-engine.js';
import { buildSandboxOptions } from './sandbox-options-builder.js';
import { probeSdkSession, runProbeSessionMode, type SdkSessionProbe } from './sdk-session-preflight.js';
import { findSessionDirectoryProblem } from './session-directory.js';
import {
  assembleSystemPrompt,
  composeSdkSystemPromptAppend,
  findGitRoot,
  loadInstructions,
  RULES_LAYER_CAP_BYTES,
  rulesLayerBytesUsed,
  type LoadInstructionsParams,
  type LoadInstructionsResult,
} from './system-prompt.js';
import { resolveEnabledBuiltinTools } from './tools/index.js';
import { CompositeToolExecutor } from './tools/composite-executor.js';
import { RuleActivator } from './rule-activation.js';
import { buildSrtSandboxWrapContext, type BashSandboxWrapContext } from './sandbox-srt-wrap.js';

const EXIT_OK = 0;
const EXIT_FATAL = 1;
const EXIT_PROTOCOL = 2;
const KNOWN_COMMAND_TYPES = new Set([
  'init',
  'user-message',
  'cancel',
  'set-auto-compaction',
  'set-model-params',
  'set-mcp-servers',
  'compact',
  'shutdown',
]);
// 500ms buffer over Bash's process-group KILL_GRACE_MS so the SIGTERM ->
// SIGKILL escalation on a stuck Bash child has time to complete before the
// shutdown drain gives up.
const TURN_DRAIN_TIMEOUT_MS = 2500;

/**
 * Upper bound on the restore-boundary compaction's provider round-trip, after
 * which the compaction is abandoned and `ready` is reported anyway.
 *
 * It is needed because `runLoop`'s serial `for await` holds `cancel` and
 * `shutdown` behind the same await that holds `ready`: an unbounded
 * compaction would not merely delay activation, it would make the worker
 * unstoppable while it waited. Unbounded, the exposure is roughly thirty
 * minutes -- the adapter's per-attempt total timeout, retried three times,
 * reachable by a stream that keeps emitting without ever ending.
 *
 * **The 60 s figure is the coincidence of two INDEPENDENT arguments, not one
 * derived from the other:** (a) it is the silence the adapter itself already
 * calls dead (its default idle timeout happens to be the same number), and
 * (b) it is a judgement about how long a user may be made to wait at
 * activation for a distillation they did not ask for. Neither implies the
 * other. If the adapter's idle timeout ever changes, that is not by itself a
 * reason for this constant to follow -- do NOT import one from the other to
 * "keep them in sync".
 *
 * **Named premise -- what this budget does NOT bound.** It bounds the
 * **provider round-trip**, and nothing else. `compact()` also awaits
 * `loadCompactionPrompt()` before that round-trip and
 * `reassembleSystemPrompt()` after it; neither takes a signal, so neither is
 * interrupted here. Both are local filesystem reads and are **assumed
 * prompt** -- the same assumption every other activation-time filesystem read
 * already makes. Threading a signal into only compaction's two reads would be
 * asymmetric theater: if the filesystem hangs, activation has already hung
 * elsewhere for the same reason. The exposure this budget was built against
 * is specific to a provider stream that keeps emitting without ending, which
 * has no filesystem analogue.
 *
 * The claim and the implementation are made to match by narrowing the claim,
 * not by widening the code -- so the guarantee is "one bounded compaction
 * operation", not "activation completes within 60 s no matter what".
 */
const RESTORE_BOUNDARY_COMPACTION_BUDGET_MS = 60_000;

/** IO seam so the loop can be driven by a test harness or the real process. */
export interface LoopIO {
  readCommands(): AsyncIterable<string>;
  writeEvent(event: EmbeddedAgentEvent | EmbeddedAgentServerOnlyEvent): void;
  logError(message: string): void;
  /** Writes `line` to stderr as it is, for a line the server parses. */
  writeStderrLine(line: string): void;
}

/** MCP client surface: connection plus the executor the loop consumes. */
export interface McpClientLike extends ToolExecutor {
  connect(baseUrl: string, token: string): Promise<void>;
}

/** Injectable construction of the loop's external dependencies. */
export interface LoopFactories {
  createMcpClient(): McpClientLike;
  createAdapter(opts: { baseUrl: string; apiKey?: string; conversationId?: string }): ProviderAdapter;
  /** Both engines' single instruction-loading seam as of Phase A (#1343)
   * (R1) -- the claude-sdk engine no longer has a separate opt-in-only
   * factory; `loadOptInInstructions` is no longer a member of this interface,
   * which makes the old SDK-arm call path structurally uncallable rather than
   * merely untested (see main.test.ts's polarity pin). */
  loadInstructions(params: LoadInstructionsParams): Promise<LoadInstructionsResult>;
  loadCompactionPrompt: typeof loadCompactionPrompt;
  /** DI seam for tests: the claude-sdk engine's construction (which
   * synchronously calls the real SDK's `query()`), so a test can inject a
   * factory that throws without needing to reach through to `SdkEngine`'s
   * own `queryFn` seam. Defaults to `(deps) => new SdkEngine(deps)`. */
  createSdkEngine(deps: SdkEngineDeps): ClaudeSdkEngine;
  /** DI seam for the claude-sdk engine's binary lookup and version check,
   * which otherwise read the real account's installation. Defaults to
   * `resolveClaudeCode` (claude-code-resolver.ts). */
  resolveClaudeCode(options: { onVersionRead: (version: string) => void }): Promise<ResolvedClaudeCode>;
  /** DI seam for the R1 resume pre-flight, which otherwise reads the real
   * `~/.claude` of whoever is running. Defaults to `probeSdkSession`. */
  probeSdkSession(sdkSessionId: string, cwd: string): Promise<SdkSessionProbe>;
  /** epic #1636 Phase 5 PR-2 DI seam: the `.mcp.json` (Project scope)
   * loader, which otherwise reads the real worktree's filesystem. Defaults to
   * `discoverProjectMcpServers` (mcp-discovery.ts). */
  discoverProjectMcpServers(
    cwd: string,
    allowedProjectMcpServers: Array<{ name: string; hash: string }>,
  ): Promise<DiscoverProjectMcpServersResult>;
  /** epic #1636 Phase 5 PR-2 DI seam: the CLI's own `~/.claude.json` reader
   * for the containment detector's expected User/Local-scope name set, which
   * otherwise reads the real executing user's config file. Defaults to
   * `readUserLocalMcpNames` (mcp-discovery.ts). */
  readUserLocalMcpNames(cwd: string): Promise<{ names: Set<string>; unavailable: boolean }>;
  /** epic #1636 Phase 5 PR-2 DI seam: the `.claude/agents/*.md` loader,
   * which otherwise walks the real worktree's filesystem up to its git root.
   * Defaults to `discoverProjectAgents` (agents-discovery.ts). */
  discoverProjectAgents(
    cwd: string,
    allowedServerNames: Set<string>,
  ): Promise<{ agents: Record<string, AgentDefinition>; warnings: string[] }>;
  /**
   * Layer 2 PR D2 (#2359) DI seam: builds the SDK's own `Options.sandbox`
   * from the `init` command's resolved `sandboxConfig` and the loop's own
   * `cwd` -- otherwise resolves real git directories via a real `git`
   * subprocess spawn and reads the real OS home directory. Defaults to
   * `buildSandboxOptions` (sandbox-options-builder.ts).
   */
  buildSandboxOptions(
    config: EmbeddedAgentSandboxConfig | null,
    cwd: string,
  ): Promise<SandboxSettings | undefined>;
  /**
   * Layer 2 PR E (#2365) DI seam: builds the openai-api engine's own
   * `Bash`-tool OS-level sandbox wrap state from the `init` command's
   * resolved `sandboxConfig` and the loop's own `cwd` -- otherwise resolves
   * real git directories via a real `git` subprocess spawn, reads the real
   * OS home directory, and checks the real `ASRT_BUN_PATH`/`ASRT_CLI_PATH`
   * binaries on disk. Defaults to `buildSrtSandboxWrapContext`
   * (sandbox-srt-wrap.ts).
   */
  buildSrtSandboxWrapContext(
    config: EmbeddedAgentSandboxConfig | null,
    cwd: string,
  ): Promise<BashSandboxWrapContext | undefined>;
  /** Documented test seam: overrides
   * {@link RESTORE_BOUNDARY_COMPACTION_BUDGET_MS} so a test can drive the
   * budget-exceeded path without waiting a real minute. Production never sets
   * it. Same class of seam as `AgentLoopDeps`'s `retryDelaysMs` / `sleep`. */
  restoreBoundaryCompactionBudgetMs?: number;
}

type InitCommand = Extract<v.InferOutput<typeof EmbeddedAgentCommandSchema>, { type: 'init' }>;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run the embedded-agent command loop. Returns the process exit code.
 * Never throws: fatal conditions emit a `fatal` event (best-effort) and resolve
 * with exit code 1.
 */
export async function runLoop(io: LoopIO, factories: LoopFactories): Promise<number> {
  let loop: AnyEngine | null = null;
  let currentTurn: Promise<void> | null = null;
  let turnActive = false;

  for await (const raw of io.readCommands()) {
    const line = raw.trim();
    if (line === '') continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      io.logError('Malformed JSON on stdin; exiting');
      return EXIT_PROTOCOL;
    }

    const type = (parsed as { type?: unknown }).type;

    // The first accepted command MUST be a valid init.
    if (loop === null) {
      const result = v.safeParse(EmbeddedAgentCommandSchema, parsed);
      if (!result.success || result.output.type !== 'init') {
        io.logError('First stdin message must be a valid init command; exiting');
        return EXIT_PROTOCOL;
      }
      // Before anything reads the session directory or an engine starts.
      const directoryProblem = await findSessionDirectoryProblem(result.output.context.cwd);
      if (directoryProblem !== null) {
        io.writeEvent({ v: 1, type: 'fatal', message: directoryProblem });
        io.logError(directoryProblem);
        return EXIT_FATAL;
      }
      const init = await initializeLoop(io, factories, result.output);
      if (init === null) {
        return EXIT_FATAL;
      }
      loop = init;
      continue;
    }

    // Forward-compat: ignore unknown command types after init.
    if (typeof type !== 'string' || !KNOWN_COMMAND_TYPES.has(type)) {
      io.logError(`Ignoring stdin message with unknown type: ${String(type)}`);
      continue;
    }

    const result = v.safeParse(EmbeddedAgentCommandSchema, parsed);
    if (!result.success) {
      io.logError(`Known command failed schema validation (${type}); exiting`);
      return EXIT_PROTOCOL;
    }
    const command = result.output;

    switch (command.type) {
      case 'init':
        io.logError('Ignoring duplicate init command');
        break;
      case 'user-message': {
        if (turnActive) {
          io.logError('Ignoring user-message received while a turn is active');
          break;
        }
        turnActive = true;
        currentTurn = loop
          .runTurn(command.id, command.text, command.attachments)
          .catch((err) => {
            io.logError(`Turn failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            turnActive = false;
          });
        break;
      }
      case 'set-auto-compaction':
        // Deliberately NOT gated on `turnActive`: the flag is only read at
        // the turn boundary, so recording it mid-turn is safe and means the
        // very next boundary already honours it.
        loop.setAutoCompaction(command.enabled);
        break;
      case 'set-model-params':
        // agent-surface.md Phase 3. Deliberately NOT gated on `turnActive`,
        // same reasoning as `set-auto-compaction` above: the openai-api loop
        // reads these values when it composes each provider request, so a
        // mid-turn change lands on the very next iteration of the turn
        // already running. Gating would silently drop the change for the
        // whole length of a long turn -- exactly the case a mid-run change
        // exists for.
        //
        // Two of these arriving in quick succession ARE serialised, on both
        // engines, so the LIVE session settles on the later of the two. The
        // openai-api engine needs nothing for this -- its apply is a
        // synchronous field replacement with nothing to interleave -- while
        // the SDK engine runs two awaited live writes per call and so chains
        // them (`SdkEngine.setModelParams`; the persisted row converging at
        // the next activation is NOT enough on its own, since the event
        // stream would meanwhile report `applied: true` for the update that
        // lost the race).
        loop.setModelParams({
          model: command.model,
          reasoningEffort: command.reasoningEffort,
          contextWindowTokens: command.contextWindowTokens,
        });
        break;
      /**
       * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md
       * §4.5 D-D "activation never waits"): the repository's approved
       * project-MCP-server set changed while this worker was running.
       * Deliberately NOT gated on `turnActive`, same reasoning as
       * `set-model-params` above: a live config write must not be silently
       * dropped because a turn happened to be in flight.
       */
      case 'set-mcp-servers': {
        switch (loop.kind) {
          case 'claude-sdk':
            loop.setMcpServers(command.allowedProjectMcpServers);
            break;
          case 'openai-api':
            // `openai-api` has no MCP discovery/approval concept at all
            // (decision 4's "declines honestly": an explicit unsupported
            // result, never a silent no-op) -- the server never sends this
            // command to that arm today, but `main.ts`'s dispatch stays
            // exhaustive on `kind` regardless, mirroring the `compact`
            // command's own claude-sdk arm above.
            io.writeEvent({ v: 1, type: 'mcp-servers-applied', applied: false, reason: 'unsupported-engine' });
            break;
          default: {
            const _exhaustive: never = loop;
            void _exhaustive;
          }
        }
        break;
      }
      case 'cancel':
        loop.cancel();
        break;
      /**
       * Slash commands, `console`-handled arm (#1572): a manual `/compact`
       * intercepted server-side and delivered as its own command, never as
       * a `user-message`. Gated on `turnActive` exactly like `user-message`
       * -- a compaction outside any turn is still "the loop is busy" from
       * this dispatcher's point of view.
       */
      case 'compact': {
        if (turnActive) {
          io.logError('Ignoring compact command received while a turn is active');
          break;
        }
        switch (loop.kind) {
          case 'openai-api':
            turnActive = true;
            currentTurn = loop
              .compactNow()
              .catch((err) => {
                io.logError(`Manual compact failed: ${err instanceof Error ? err.message : String(err)}`);
              })
              .finally(() => {
                turnActive = false;
              });
            break;
          case 'claude-sdk': {
            // The server never sends this command to a claude-sdk worker
            // today -- its own `/compact` is `engine`-handled instead -- but
            // `ClaudeSdkEngine` has no `compactNow` member at all, so this
            // arm is reachable by the type system's own exhaustiveness
            // requirement rather than defensive coding. Decision 4's
            // "declines honestly": an explicit unsupported result, never a
            // silent no-op, brackets exactly like `AgentLoop.compactNow`'s
            // own `failCompaction` (state active -> turn-error -> state idle)
            // so the console sees the same shape it would for a compaction
            // failure.
            io.writeEvent({ v: 1, type: 'state', state: 'active' });
            io.writeEvent({ v: 1, type: 'turn-error', turnId: crypto.randomUUID(), message: COMPACT_TOOL_UNSUPPORTED_RESULT });
            io.writeEvent({ v: 1, type: 'state', state: 'idle' });
            break;
          }
          default: {
            const _exhaustive: never = loop;
            void _exhaustive;
          }
        }
        break;
      }
      case 'shutdown':
        return await gracefulExit(loop, currentTurn);
    }
  }

  // stdin EOF: same as shutdown.
  return await gracefulExit(loop, currentTurn);
}

async function initializeLoop(
  io: LoopIO,
  factories: LoopFactories,
  init: InitCommand,
): Promise<AnyEngine | null> {
  if (init.engine === 'openai-api') {
    // Memory layer (epic #1636 Phase 2): `memoryDir` is passed at every
    // `loadInstructions` call site with no engine branch -- here, in
    // `reassembleSystemPrompt` below, in the claude-sdk arm, and in the
    // server's restore branch (embedded-agent-worker-service.ts).
    const instructions = await factories.loadInstructions({
      cwd: init.context.cwd,
      instructionsList: init.instructions,
      memoryDir: init.context.memoryDir,
    });
    const systemPrompt = assembleSystemPrompt({
      context: init.context,
      instructions,
      definitionSystemPrompt: init.systemPrompt,
    });

    const mcp = factories.createMcpClient();
    let tools: ToolDefinition[];
    let executor: ToolExecutor;
    // Phase B (#1343 R1): the SAME `instructions` result computed above for
    // the system prompt -- never a second `loadInstructions` call -- is
    // where `scopedRules` comes from. The remaining lazy-activation budget is
    // the rules-layer cap minus whatever the eager unscoped layer already
    // spent (`rulesLayerBytesUsed`), so the two allowances can never overlap.
    const gitRoot = (await findGitRoot(init.context.cwd)) ?? init.context.cwd;
    const ruleActivator = new RuleActivator({
      scopedRules: instructions.scopedRules ?? [],
      gitRoot,
      cwd: init.context.cwd,
      remainingBudgetBytes: RULES_LAYER_CAP_BYTES - rulesLayerBytesUsed(instructions),
    });
    try {
      await mcp.connect(init.mcp.baseUrl, init.mcp.token);
      const builtins = resolveEnabledBuiltinTools(init.enabledTools);
      // Layer 2 PR E (#2365): build the OS-level sandbox wrap for this
      // engine's own `Bash` tool. `init.sandboxConfig` is `null` when the
      // server-resolved policy is unresolved, or carries `enabled: false`
      // (Layer 2 PR F3a, #2371 -- the server no longer collapses a
      // resolved-but-disabled config to `null`) -- `buildSrtSandboxWrapContext`
      // returns `undefined` in both cases, leaving `ctx.sandboxWrap` unset
      // (byte-identical to before this PR). An `'unavailable'` result is
      // NOT fatal -- the worker still starts; only a `Bash` call fails
      // closed, per call, until the deployment's `ASRT_CLI_PATH`/
      // `ASRT_BUN_PATH` are fixed.
      const sandboxWrap = await factories.buildSrtSandboxWrapContext(init.sandboxConfig, init.context.cwd);
      if (sandboxWrap?.status === 'unavailable') {
        io.logError(
          'openai-api sandbox wrap requested but the srt CLI could not be located; Bash calls will fail closed until resolved',
        );
      }
      const composite = new CompositeToolExecutor({
        mcp,
        builtins,
        ctx: {
          locationPath: init.context.cwd,
          attachmentRoots: init.context.attachmentRoots,
          // Memory layer: the WRITE half's confinement root (Read/Write/Edit
          // only -- see BuiltinToolContext.memoryRoot).
          memoryRoot: init.context.memoryDir,
          sandboxWrap,
          // Layer 2 PR F3a (#2371): threaded from the SAME `init.sandboxConfig`
          // as `sandboxWrap` above, independent of `config.enabled` -- this
          // engine's `Bash` tool permission-checks every command regardless
          // of whether the OS-level sandbox wrap itself is active. Absent
          // when `init.sandboxConfig` is `null` (unresolved server-side).
          bashRules: init.sandboxConfig?.bashRules,
          sandboxRefusalText: init.sandboxRefusalText,
        },
        ruleActivator,
        onNameCollision: (name) =>
          io.logError(`Builtin tool "${name}" collides with an MCP tool of the same name; builtin wins`),
      });
      tools = await composite.listTools();
      // The loop reserves the compaction tool's name for itself and
      // intercepts it by name before dispatch, so an MCP tool published under
      // that name would be permanently unreachable -- and the provider would
      // receive two definitions with one name, which a strict
      // OpenAI-compatible provider can reject. Filtered here, next to the
      // builtin-vs-MCP collision above, because this is where the merged list
      // is produced; the name itself is owned by `AgentLoop` (see
      // compact-tool.ts, which explains why the tool sits outside
      // `enabledTools`).
      tools = tools.filter((t) => {
        if (t.name !== COMPACT_TOOL_NAME) return true;
        io.logError(
          `MCP tool "${COMPACT_TOOL_NAME}" collides with the loop's reserved compaction tool; the reserved tool wins`,
        );
        return false;
      });
      executor = composite;
    } catch (err) {
      const message = `MCP connection failed: ${err instanceof Error ? err.message : String(err)}`;
      io.writeEvent({ v: 1, type: 'fatal', message });
      io.logError(message);
      return null;
    }

    const adapter = factories.createAdapter({
      baseUrl: init.provider.baseUrl,
      apiKey: init.provider.apiKey,
      conversationId: init.context.workerId,
    });

    let restoredConversation = init.restoredConversation;
    if (restoredConversation && restoredConversation.length > 0) {
      const [first, ...rest] = restoredConversation;
      if (first.role === 'system') {
        // The server-side restore reconstruction reads AGENTS.md/instructions
        // AS THE SERVER PROCESS'S OWN OS USER, which silently degrades in
        // multi-user mode (worktree not readable by that user). The loop runs
        // as the REQUESTING user and already computed a
        // correctly-permissioned `systemPrompt` above -- use it instead of the
        // server's placeholder, for both restore shapes (fresh system-prompt
        // seed and the compaction seed pair both start with a system
        // message at index 0).
        restoredConversation = [{ ...first, content: systemPrompt }, ...rest];
      }
    }

    // Phase B (#1343 R4), openai-api only: a rule already delivered by a
    // PRIOR incarnation -- its content already present in the conversation
    // the model is resuming into -- must not be re-activated in THIS
    // incarnation. `init.activatedRuleNames` is the structural fact the
    // server-side restore reconstruction (restore.ts's `reconstructConversation`,
    // via `EmbeddedAgentWorkerService`) collected from the restored window's
    // `tool-result` events' own `activatedRules` field -- NEVER parsed out
    // of `restoredConversation`'s text. A restored `role:'tool'` message
    // whose content happens to CONTAIN the literal `[rule activated: ...]`
    // substring (another tool's own output, coincidentally or maliciously)
    // has no effect here: nothing in this file inspects that text. claude-sdk
    // resume is explicitly out of scope here: the SDK resumes its own
    // session state rather than being handed a reconstruction, so
    // `activatedRuleNames` is never representable on that arm (see the
    // type's doc comment), and a repeated injection there is an accepted,
    // documented cost-only duplication (see rule-activation.ts).
    if (init.activatedRuleNames !== undefined && init.activatedRuleNames.length > 0) {
      ruleActivator.seedActivated(init.activatedRuleNames);
    }

    // Message-attachment resolution: turn each restored user message's
    // `attachments` reference into real content, through the SAME
    // `buildUserMessageContent` seam the live turn path (agent-loop.ts's
    // `runUserTurn`) uses -- the one shared resolve-then-build call site the
    // live and restore paths are both required to go through. Non-user
    // entries (system/assistant/tool) have no attachment concept and pass
    // through structurally unchanged.
    let resolvedConversation: ChatMessage[] | undefined;
    if (restoredConversation) {
      resolvedConversation = await Promise.all(
        restoredConversation.map(async (msg): Promise<ChatMessage> => {
          if (msg.role !== 'user') return msg;
          if (!msg.attachments || msg.attachments.length === 0) return { role: 'user', content: msg.content };
          const content = await buildUserMessageContent(
            msg.content,
            msg.attachments,
            init.context.attachmentRoots ?? [],
            init.provider.supportsImages ?? false,
          );
          return { role: 'user', content };
        }),
      );
    }

    const loop = new AgentLoop({
      adapter,
      model: init.provider.model,
      // agent-surface.md Ruling 3 (#1554): the resolved worker-override,
      // or absent when no override is set for this worker. Pass-through --
      // no local value validation, the provider is the authority.
      ...(init.provider.reasoningEffort !== undefined ? { reasoningEffort: init.provider.reasoningEffort } : {}),
      tools,
      executor,
      emit: (event) => io.writeEvent(event),
      systemPrompt,
      maxToolIterations: init.maxToolIterations,
      restoredConversation: resolvedConversation,
      attachmentRoots: init.context.attachmentRoots ?? [],
      supportsImages: init.provider.supportsImages ?? false,
      // The restore-boundary seed: openai-api arm only, so `init` is narrowed
      // to it by the engine check that already gates this whole branch. Absent when the
      // restored log held no reading -- the loop's estimator fallback stands.
      ...(init.engine === 'openai-api' && init.restoredUsage !== undefined
        ? { restoredUsage: init.restoredUsage }
        : {}),
      compaction: {
        auto: init.compaction.auto,
        contextWindowTokens: init.compaction.contextWindowTokens,
        threshold: init.compaction.threshold,
      },
      reassembleSystemPrompt: async () => {
        const reloadedInstructions = await factories.loadInstructions({
          cwd: init.context.cwd,
          instructionsList: init.instructions,
          memoryDir: init.context.memoryDir,
        });
        return assembleSystemPrompt({
          context: init.context,
          instructions: reloadedInstructions,
          definitionSystemPrompt: init.systemPrompt,
        });
      },
      loadCompactionPrompt: async () => {
        const { content } = await factories.loadCompactionPrompt({ cwd: init.context.cwd });
        return content;
      },
    });

    // Compaction at the restore boundary (#1411): evaluated here, awaited
    // BEFORE `ready`. See docs/design/embedded-agent-worker.md "Compaction at
    // the restore boundary" -- awaiting inside init is by itself what keeps a
    // `user-message` from interleaving, since this function runs inside
    // `runLoop`'s serial `for await` over stdin; and the server hangs both
    // initial-prompt delivery and the restore-info completion flip off
    // `ready`, so gating it makes both fire against the post-compaction
    // conversation.
    //
    // "Before `ready`" means before the compaction FINISHES, never before it
    // SUCCEEDS: `ready` is emitted unconditionally below. A provider that is
    // down at activation must not be able to wedge the worker -- the
    // preserve-on-failure path leaves the conversation intact and the first
    // user turn simply overflows, which is the accepted behaviour when no
    // context window is configured either. The catch enforces that invariant
    // for the residual class `compact()` does not already swallow.
    //
    // The await is BOUNDED rather than raced: `loop.cancel()` aborts the
    // in-flight distillation, which `compact()` already handles through its
    // existing canceled branch (turn-error, conversation untouched), and the
    // await then returns promptly. Racing instead would let `ready` fire
    // while the compaction was mid-splice, reintroducing exactly the
    // interleaving this ordering exists to prevent. A timer that fires in the
    // gap between completion and `clearTimeout` is harmless: `cancel()` is a
    // no-op once no turn is in flight.
    const budgetMs =
      factories.restoreBoundaryCompactionBudgetMs ?? RESTORE_BOUNDARY_COMPACTION_BUDGET_MS;
    const budgetTimer = setTimeout(() => loop.cancel(), budgetMs);
    try {
      await loop.compactAtRestoreBoundaryIfNeeded();
    } catch (err) {
      io.logError(
        `Restore-boundary compaction failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(budgetTimer);
    }

    io.writeEvent({ v: 1, type: 'ready' });
    return loop;
  }

  // SDK Engine Phase 1 (docs/design/embedded-agent-sdk-engine.md §4): the
  // claude-sdk engine talks to MCP and builtin tools entirely differently
  // from the native loop -- it does NOT go through McpToolClient /
  // resolveEnabledBuiltinTools / restore-conversation reconstruction.
  // Transcript Restore reaches this engine as `init.resume` (R1), NOT as
  // `restoredConversation`: the SDK resumes its own session state rather
  // than being handed a reconstruction. `init.restoredConversation`, if
  // present on a claude-sdk init command, is still intentionally
  // ignored/unused here -- the server computes it for the UI's restore-info
  // on both engines, and feeding it to the SDK as well would make two
  // writers of one conversation.
  // SdkEngine's own constructor emits `ready` (via the injected `emit`
  // callback below) synchronously, immediately after starting its
  // background stream consumer -- NEVER gated on the SDK's own system:init
  // handshake. See SdkEngine's constructor comment and
  // docs/design/embedded-agent-sdk-engine.md Appendix A.2's `ready` row for
  // the live-probed finding this decouples from. Unlike the openai-api
  // branch above, this function does not emit `ready` itself for this arm.
  //
  // Instruction loader (Phase A, R1 -- supersedes the §4
  // compatibility matrix's original "opt-in instructions[] only" row): the
  // SDK's own NATIVE settings-derived discovery stays disabled
  // (`settingSources: []`, unchanged by this PR -- see sdk-engine.ts's
  // `buildOptions`), but this engine now calls the SAME `loadInstructions`
  // the openai-api branch above does -- global layer, chain (git-root-to-cwd
  // AGENTS.md/CLAUDE.md), opt-in `instructions[]`, and the `.claude/rules`
  // layer -- loaded here (this function is already async, same shape as the
  // openai-api branch's own `loadInstructions` call above) and composed into
  // the SDK's `systemPrompt.append` alongside the definition system prompt,
  // BEFORE `SdkEngine` is constructed -- `SdkEngine`'s constructor stays
  // fully synchronous (it calls the SDK's own `query()` immediately), so the
  // already-loaded content is passed in as a plain string rather than a file
  // list for the engine to read itself.
  try {
    // First, so that a refusal comes before any event of a session that will
    // not start.
    const claudeCode = await factories.resolveClaudeCode({
      onVersionRead: (found) => io.writeStderrLine(formatClaudeCodeVersionLine(DECLARED_CLAUDE_CODE_VERSION, found)),
    });

    const instructions = await factories.loadInstructions({
      cwd: init.context.cwd,
      instructionsList: init.instructions,
      memoryDir: init.context.memoryDir,
    });
    const systemPromptAppend = composeSdkSystemPromptAppend({
      context: init.context,
      instructions,
      definitionSystemPrompt: init.systemPrompt,
    });

    // Phase B (#1343 R1), claude-sdk slice: the SAME `instructions` result
    // computed above for `systemPromptAppend` -- never a second
    // `loadInstructions` call -- is where `scopedRules` comes from, mirroring
    // the openai-api arm above exactly. The remaining lazy-activation budget
    // is the rules-layer cap minus whatever the eager unscoped layer already
    // spent (`rulesLayerBytesUsed`), so the two allowances can never overlap.
    //
    // R4, claude-sdk resume: deliberately NO seeding here, unlike the
    // openai-api arm's `ruleActivator.seedActivated(...)` call above. The SDK
    // session already holds the earlier injection in its own resumed
    // transcript, and this engine has no reconstructed conversation to scan
    // markers out of -- a fresh `RuleActivator` with an empty activated-set
    // is constructed on EVERY incarnation, including a resume, and a resumed
    // incarnation may therefore inject a rule a second time. This is an
    // accepted, documented cost-only duplication (see rule-activation.ts's
    // module doc comment) -- do NOT add seeding logic here; that would be a
    // second writer of state the SDK itself owns.
    const sdkGitRoot = (await findGitRoot(init.context.cwd)) ?? init.context.cwd;
    const ruleActivator = new RuleActivator({
      scopedRules: instructions.scopedRules ?? [],
      gitRoot: sdkGitRoot,
      cwd: init.context.cwd,
      remainingBudgetBytes: RULES_LAYER_CAP_BYTES - rulesLayerBytesUsed(instructions),
    });

    // Transcript Restore, R1: pre-flight the resume id before constructing.
    // A resume the SDK will refuse does not fail at construction -- it fails
    // once a turn is in flight, and takes the user's first message with it.
    // Checking here turns that into a filesystem read (see
    // sdk-session-preflight.ts for why this runs in the subprocess rather
    // than on the server).
    //
    // The probe's `not-found` and `error` both start this session fresh, and
    // the server today keeps the persisted id on both -- only a `refused`
    // resume clears it. They are still reported as DIFFERENT reasons rather
    // than as one "the pre-flight said no", because they assert different
    // things: `not-found` is the SDK saying it could not find the session,
    // `error` is the lookup not running at all. That difference is what the
    // persisted transcript row records, and it is what a future SDK -- one
    // whose store propagates read errors instead of swallowing them -- would
    // need in order to act on the two differently. Flattening them here
    // would make that unrecoverable downstream.
    let resume: string | undefined;
    if (init.resume !== undefined) {
      const requested = init.resume.sdkSessionId;
      const probe = await factories.probeSdkSession(requested, init.context.cwd);
      switch (probe) {
        case 'found':
          resume = requested;
          break;
        case 'not-found':
          io.writeEvent({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: requested, reason: 'not-found' });
          io.logError(`SDK session ${requested} not found at activation; starting a fresh session`);
          break;
        case 'error':
          io.writeEvent({ v: 1, type: 'sdk-resume-failed', requestedSdkSessionId: requested, reason: 'lookup-failed' });
          io.logError(
            `SDK session ${requested} could not be looked up at activation; starting a fresh session and keeping the id for the next activation`,
          );
          break;
        default: {
          const _exhaustive: never = probe;
          void _exhaustive;
        }
      }
    }

    // epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5):
    // discover the worktree's declared MCP servers (Project scope) and, if
    // `Task` is enabled, its subagents -- BEFORE `createSdkEngine` below
    // constructs the engine (which calls the real SDK's `query()`
    // synchronously). Discovery failures never abort activation: both
    // `discoverProjectMcpServers` and `readUserLocalMcpNames` are documented
    // as never throwing, declaring a read/parse failure on the event instead
    // (`mcpJsonError` / `userLocalNamesUnavailable` below); only engine
    // CONSTRUCTION failure (this function's own enclosing `catch`) keeps the
    // existing `fatal` path.
    const mcpDiscovery = await factories.discoverProjectMcpServers(
      init.context.cwd,
      init.allowedProjectMcpServers,
    );
    const userLocalNames = await factories.readUserLocalMcpNames(init.context.cwd);

    // §4.5 D-B / D-F, Architect ruling (B): EVERY `allowed` or `pending`
    // discovered entry is stored into `discoveredProjectMcpServers` -- not
    // only the currently-allowed subset -- because this map is the ONLY
    // place a real server config lives in this process; the server never
    // holds one, and a `pending` entry allowed LATER (via a live
    // `set-mcp-servers` command) must already have a resolvable config
    // sitting here when that command arrives. `rejected-reserved` and
    // `invalid` entries are excluded: the former can never legitimately
    // start regardless of any future decision, and the latter has no usable
    // config to resolve against (see `DiscoveredMcpServer`'s own doc
    // comment on its `hash: ''` fallback).
    //
    // `${VAR}` substitution (§4.5 D-F) runs here, ONCE per discovered entry
    // going into the map -- not deferred to `set-mcp-servers` time -- from
    // THIS subprocess's own environment (the login shell's profile under
    // elevation, the cleaned server environment otherwise). Never before the
    // hash above is computed, and never for `env`/`headers`/`url`, which the
    // CLI already expands natively.
    const discoveredProjectMcpServers = new Map<string, { hash: string; config: McpServerConfig }>();
    const initialAllowedNames = new Set<string>();
    for (const entry of mcpDiscovery.servers) {
      if (entry.decision !== 'allowed' && entry.decision !== 'pending') continue;
      if (entry.decision === 'allowed') initialAllowedNames.add(entry.name);
      let config: McpServerConfig = entry.config;
      if (config.type === 'stdio' && config.args !== undefined) {
        const { args, warnings } = applyArgSubstitution(entry.name, config.args, process.env);
        for (const warning of warnings) console.warn(warning);
        config = { ...config, args };
      }
      discoveredProjectMcpServers.set(entry.name, { hash: entry.hash, config });
    }

    // Form (a) (see sdk-engine.ts's `emitMcpServersDiscovered` doc comment
    // for forms (b)/(c)): emitted ONCE per activation, project entries only,
    // `status` absent -- `system:init` has not happened yet at this point,
    // so there is nothing to report a live connection status from. `hash` is
    // omitted only for a `decision: 'invalid'` entry, which has no
    // computable hash (see `DiscoveredMcpServer`'s own doc comment).
    io.writeEvent({
      v: 1,
      type: 'mcp-servers-discovered',
      servers: mcpDiscovery.servers.map((entry) => ({
        name: entry.name,
        scope: 'project' as const,
        decision: entry.decision,
        ...(entry.decision !== 'invalid' ? { hash: entry.hash } : {}),
      })),
      ...(mcpDiscovery.mcpJsonError !== undefined ? { mcpJsonError: mcpDiscovery.mcpJsonError } : {}),
      ...(userLocalNames.unavailable ? { userLocalNamesUnavailable: true as const } : {}),
    });

    // §4.5's "Subagents" discovery rule: `.claude/agents/*.md` definitions
    // are only ever meaningful when `Task` is enabled (the precondition
    // `discoverProjectAgents`'s own doc comment names as the caller's
    // responsibility) -- an empty `{}` is passed to the engine otherwise,
    // never a discovery call that would do filesystem work for nothing.
    const enabledToolNames = init.enabledTools ?? DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS;
    let agents: Record<string, AgentDefinition> = {};
    if (enabledToolNames.includes('Task')) {
      const agentsResult = await factories.discoverProjectAgents(init.context.cwd, initialAllowedNames);
      for (const warning of agentsResult.warnings) console.warn(warning);
      agents = agentsResult.agents;
    }

    // Layer 2 PR D2 (#2359): build the OS-level sandbox for this engine's
    // own `Bash` tool BEFORE `createSdkEngine` (which calls the real SDK's
    // `query()` synchronously). `init.sandboxConfig` is `null` when the
    // server-resolved policy is unresolved, or carries `enabled: false`
    // (Layer 2 PR F3a, #2371 -- the server no longer collapses a
    // resolved-but-disabled config to `null`) -- `buildSandboxOptions`
    // returns `undefined` in both cases, leaving `Options.sandbox` unset. A
    // failure here (anything other than "not a git repository", which
    // resolves to "no git overlay") is a genuine activation-time failure and
    // propagates naturally to this function's own enclosing `catch`, the
    // same as any other construction-time throw in this branch.
    const sandboxOptions = await factories.buildSandboxOptions(init.sandboxConfig, init.context.cwd);

    return factories.createSdkEngine({
      cwd: init.context.cwd,
      claudeCodePath: claudeCode.path,
      model: init.provider.model,
      sandboxOptions,
      // This agent's own Bash permission rules, enforced against the SDK's
      // native `Bash` tool via a `PreToolUse` hook (see
      // `SdkEngineDeps.bashRules`'s doc comment), independent of
      // `config.enabled`. Passed through verbatim, undefaulted: `undefined`
      // only when `init.sandboxConfig` is `null` (unresolved server-side),
      // and the hook itself REFUSES the call in that case rather than this
      // call site papering over it with empty rules.
      bashRules: init.sandboxConfig?.bashRules,
      sandboxRefusalText: init.sandboxRefusalText,
      systemPromptAppend,
      enabledTools: init.enabledTools,
      mcp: init.mcp,
      emit: (event) => io.writeEvent(event),
      autoCompaction: init.compaction.auto,
      disableClaudeAiConnectors: init.disableClaudeAiConnectors,
      attachmentRoots: init.context.attachmentRoots ?? [],
      ruleActivator,
      discoveredProjectMcpServers,
      initialAllowedProjectMcpServers: init.allowedProjectMcpServers,
      expectedMcpServerNames: { userLocal: userLocalNames.names, unavailable: userLocalNames.unavailable },
      agents,
      // Transcript Restore, R1: the ONLY path by which a resume id reaches
      // the engine. Absent means a fresh session -- a first-ever
      // activation, a worker with no persisted id, or an id the pre-flight
      // above could not find or could not look up.
      ...(resume !== undefined ? { resume } : {}),
      // agent-surface.md Ruling 3 (#1554): the resolved worker-override,
      // or absent when no override is set for this worker.
      ...(init.provider.effort !== undefined ? { effort: init.provider.effort } : {}),
    });
  } catch (err) {
    const message =
      err instanceof ClaudeCodeRefusalError
        ? err.message
        : `SDK engine construction failed: ${err instanceof Error ? err.message : String(err)}`;
    io.writeEvent({ v: 1, type: 'fatal', message });
    io.logError(message);
    return null;
  }
}

async function gracefulExit(
  loop: AnyEngine | null,
  currentTurn: Promise<void> | null,
): Promise<number> {
  if (loop !== null && currentTurn !== null) {
    loop.cancel();
    await Promise.race([currentTurn, delay(TURN_DRAIN_TIMEOUT_MS)]);
  }
  if (loop !== null) {
    switch (loop.kind) {
      case 'openai-api':
        // Nothing to release beyond normal GC -- there is no `dispose` on
        // `OpenAiApiEngine` at all (see engine-types.ts).
        break;
      case 'claude-sdk':
        // Releases the SDK engine's Query/child claude process, which
        // otherwise leaks when this process exits.
        loop.dispose();
        break;
      default: {
        const _exhaustive: never = loop;
        void _exhaustive;
      }
    }
  }
  return EXIT_OK;
}

/**
 * The one method this module needs from a stream reader. Deliberately NOT
 * `ReadableStreamDefaultReader<Uint8Array>`: that global type is declared
 * differently by `@types/node`'s `stream/web` augmentation (used implicitly
 * once `"node"` is in a tsconfig's `types`) than by `bun-types`' own
 * augmentation (which adds a `readMany()` member `Bun.stdin.stream()`'s real
 * reader has but a synthetic test `ReadableStream`'s does not) -- pinning
 * this function's parameter to either concrete type makes it reject a
 * reader built from the other. A minimal structural interface accepts both.
 */
interface AsyncByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

/**
 * Reader-loop form, not `for await (... of someStream)`: the same pattern
 * embedded-agent-worker-service.ts's `readStdout` uses for its own
 * `ReadableStream<Uint8Array>`. Avoids depending on `ReadableStream`'s
 * async-iterator typing at all, which packages/integration's DOM-lib
 * tsconfig doesn't declare the same way Bun's lib does -- a `for await`
 * form here stopped typechecking once this file became reachable from a
 * packages/integration test (Phase A's subprocess-boundary integration
 * case), even though nothing about runtime behavior changed. Takes the
 * reader (not the stream) so a test can drive it with a synthetic
 * `ReadableStream` instead of the real `Bun.stdin.stream()`.
 */
export async function* readLinesFromReader(reader: AsyncByteReader): AsyncIterable<string> {
  const splitter = new NdjsonLineSplitter();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const { lines } = splitter.push(decoder.decode(value, { stream: true }));
    for (const line of lines) yield line;
  }
  const tail = splitter.carry;
  if (tail.length > 0) yield tail;
}

function readStdinLines(): AsyncIterable<string> {
  return readLinesFromReader(Bun.stdin.stream().getReader());
}

function writeEvent(event: EmbeddedAgentEvent | EmbeddedAgentServerOnlyEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (import.meta.main && process.argv[2] === SDK_SESSION_PROBE_ARG) {
  // The verdict goes to stderr: stdout is the wire protocol's channel only.
  runProbeSessionMode(process.argv.slice(2), (line) => process.stderr.write(`${line}\n`))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(EXIT_FATAL);
    });
} else if (import.meta.main) {
  const io: LoopIO = {
    readCommands: readStdinLines,
    writeEvent,
    logError: (message) => console.error(message),
    writeStderrLine: (line) => process.stderr.write(`${line}\n`),
  };
  const factories: LoopFactories = {
    createMcpClient: () => new McpToolClient(),
    createAdapter: (opts) => new OpenAIChatAdapter({ ...opts, fetchFn: createOutboundFetch() }),
    loadInstructions,
    loadCompactionPrompt,
    createSdkEngine: (deps) => new SdkEngine(deps),
    resolveClaudeCode,
    probeSdkSession,
    discoverProjectMcpServers,
    readUserLocalMcpNames,
    discoverProjectAgents,
    buildSandboxOptions,
    buildSrtSandboxWrapContext,
  };
  runLoop(io, factories)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(EXIT_FATAL);
    });
}
