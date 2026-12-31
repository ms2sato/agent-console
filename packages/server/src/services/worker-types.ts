/**
 * Internal worker types used by SessionManager and WorkerManager.
 * These types represent in-memory worker state with PTY and callbacks.
 *
 * Public API types (Worker, AgentWorker, etc.) are defined in @agent-console/shared.
 */

import type { Subprocess, FileSink } from 'bun';
import type { AgentActivityState, ExitReason, RestorePreservation } from '@agent-console/shared';
import type { PtyInstance } from '../lib/pty-provider.js';
import type { ActivityDetector } from './activity-detector.js';

/**
 * Transcript Restore: what the client is told about this incarnation's
 * restore -- success or failure (#1449). Mirrors the `restore-info`
 * `WorkerServerMessage` wire shape in `@agent-console/shared`'s
 * `types/session.ts` exactly (minus `type`/`epoch`, which are added by
 * `EmbeddedAgentWorkerService.getRestoreInfo` / routes.ts).
 *
 * Lives here rather than in `embedded-agent-worker-service.ts` (where it was
 * first defined) because its scope is "what a worker callback is told about
 * a restore" -- a `worker-types.ts`-level concept, this file's `WorkerCallbacks.
 * onRestoreInfo` below being the direct consumer -- not an embedded-agent-
 * service-level one; it only started there because that was the first module
 * that needed it (`design-principles.md`: a type's home is the scope of the
 * concept it models, not which module first needed it). `embedded-agent-
 * worker-service.ts` now imports this type FROM here (type-only) rather than
 * defining it, and does NOT re-export it: `worker-types.js` is the single
 * canonical import path, so `session-manager.ts`'s pre-existing import was
 * redirected here in the same change rather than left pointing at a
 * re-export -- one entry point to this fact, not two with no reason to
 * prefer either.
 *
 * A prior version of this file instead imported `RestoreInfo` type-only FROM
 * `embedded-agent-worker-service.ts`. That also happened to close a cycle --
 * `embedded-agent-worker-service.ts` -> `internal-types.ts` ->
 * `worker-types.ts` -> back to `embedded-agent-worker-service.ts`, every
 * edge type-only -- that the circularity linter formerly used in CI
 * rejected outright, because it parsed import statements syntactically and
 * could not distinguish `import type` from a value import. That linter has
 * since been retired; dependency-cruiser's `no-circular` rule now permits
 * an all-type-only ring like that one (see its `viaOnly` clause in
 * `.dependency-cruiser.cjs`), so reverting to the prior arrangement would
 * no longer trip CI. The type stays here regardless -- the
 * design-principles.md reasoning above is the live, independent reason,
 * not the retired linter's blind spot.
 *
 * `sdkResumed` is R1's addition and is THREE-VALUED -- `undefined` means
 * "this engine has no such concept" (`openai-api` never sets it), `false`
 * means "this incarnation's SDK session did not resume" -- defined by the
 * OUTCOME, never by an attempt or an intent: one of its four routes is a
 * worker with no persisted session id, where neither exists. The route list
 * lives with the wire type in `types/session.ts`. Collapsing `undefined`
 * with `false` via a negation would show a divergence notice on every
 * `openai-api` worker, which is why consumers test `=== false`. This applies
 * IDENTICALLY to both members of the union below.
 *
 * Per #1447's C2 refinement: a divergence between what the model remembers
 * and what the display shows has a direction. D1 (display ahead of memory)
 * is what the success member's `sdkResumed: false` means. D2 (memory ahead
 * of display -- `claude-sdk` restore failure, `sdkSessionId` survives) and
 * Loss (both gone -- `openai-api` restore failure) are both carried by the
 * `failed: true` member below; the client derives D2 vs Loss from engine +
 * `sdkResumed`. See #1447 and #1449 for the full framework, not restated
 * here.
 *
 * This failure member is designed to survive into #1447 stage 4 as its
 * declaration channel, unchanged: stage 4 changes what gets PRESERVED
 * (sidecar -> in-band display), not HOW a failure is declared.
 */
export type RestoreInfo =
  | {
      failed?: false;
      /**
       * Passed through verbatim from `reconstructConversation`'s outcome,
       * which is the single writer of this count -- see its JSDoc for the
       * definition (transcript-derived entries, compaction summary
       * included, synthetic system prompt excluded). This layer must not
       * derive it from the conversation array: doing so requires knowing
       * the seed's shape, which is the restore module's private business.
       */
      restoredMessageCount: number;
      repairedToolCallIds: string[];
      completed: boolean;
      sdkResumed?: boolean;
    }
  | {
      failed: true;
      sdkResumed?: boolean;
      /**
       * R4 (#1447 stage 4): what happened to the pre-failure transcript.
       * See the wire type's doc comment
       * (`types/session.ts`'s `restore-info` failure member) for the full
       * rationale of each value -- this mirrors it exactly, since
       * `getRestoreInfo`'s result is spread verbatim into the wire message.
       */
      preservation?: RestorePreservation;
    };

/**
 * Callbacks for worker lifecycle events (data, exit, activity changes).
 * Used when attaching WebSocket connections to workers.
 * Multiple connections can be attached to a single worker (e.g., multiple browser tabs).
 */
export interface WorkerCallbacks {
  /**
   * Live output chunk. `offset` is the absolute end position in the cumulative
   * stream; `epoch` is the incarnation generation identifier, snapshotted with
   * the chunk so a response never pairs one incarnation's bytes with another's
   * epoch (terminal-history-paging.md §3.4).
   */
  onData: (data: string, offset: number, epoch: number) => void;
  onExit: (exitCode: number, signal: string | null, reason?: ExitReason) => void;
  onActivityChange?: (state: AgentActivityState) => void;
  /** Transcript Restore (#1123 success / #1205 completion / #1449 failure) push -- see EmbeddedAgentWorkerService. Embedded-agent workers only. */
  // `sdkResumed` (R1) is optional and THREE-VALUED: absent means the engine
  // has no such concept, `false` means a resume did not take. Consumers must
  // test `=== false`, never `!sdkResumed`. Applies identically to both
  // members of `RestoreInfo` below (success and #1449 failure).
  onRestoreInfo?: (info: RestoreInfo) => void;
}

/**
 * Base interface for all internal workers.
 */
export interface InternalWorkerBase {
  id: string;
  name: string;
  createdAt: string;
}

/**
 * Disposable interface for cleaning up PTY event handlers.
 */
export interface Disposable {
  dispose: () => void;
}

/**
 * Base interface for PTY-based workers (agent, terminal).
 * Uses Map to support multiple concurrent WebSocket connections (e.g., multiple browser tabs).
 * After server restart, pty may be null until the worker is activated via WebSocket connection.
 */
export interface InternalPtyWorkerBase extends InternalWorkerBase {
  pty: PtyInstance | null;  // null = not yet activated after server restart
  outputBuffer: string;
  outputOffset: number;  // Current absolute output offset in bytes (cumulative stream position)
  // Generation identifier of the current incarnation (ms timestamp). Loaded
  // from the manifest at activation; a new value is minted on worker restart.
  // Tags every `output` message so the client can detect a restart (§3.4).
  epoch: number;
  // Map of connection ID to callbacks - supports multiple simultaneous connections
  connectionCallbacks: Map<string, WorkerCallbacks>;
  // Disposables for PTY event handlers - cleaned up when worker is killed
  disposables?: Disposable[];
}

/**
 * Internal agent worker with PTY, activity detection, and agent-specific state.
 */
export interface InternalAgentWorker extends InternalPtyWorkerBase {
  type: 'agent';
  agentId: string;
  activityState: AgentActivityState;
  activityDetector: ActivityDetector | null;  // null when pty is null
  loginShellSentinel?: string;
  /** Where this activation's Claude Code keeps its files, once read. Not persisted. */
  claudeConfigDir?: string;
  /** What the poll of the current conversation remembers about this worker. Not persisted. */
  conversationPoll?: {
    /** A person's input at or after this time makes the worker due. */
    readFrom?: number;
    unknownReason?: string;
    /** The id in memory could not be saved; the next tick saves it again. */
    unsaved?: boolean;
    /** `refused` or `unreadable` answers in a row since the input at `inputAt`. */
    failures?: { count: number; inputAt: number };
    warned: Set<string>;
  };
  pendingCommand?: string;
  /**
   * Settles when the command has been typed into the shell (the post-sentinel
   * injection write), or when the PTY exits before that happens, so a waiter
   * never hangs on a dead worker. Created at activation next to
   * `pendingCommand`; `resolve` is idempotent. Absent on a worker that was
   * never activated.
   */
  commandInjection?: { promise: Promise<void>; resolve: () => void };
  /**
   * Bytes of PTY output received since the command was typed (the shell's echo of
   * the typed command counts; everything before the login-shell sentinel does
   * not). Reset on each activation. Read by `SessionManager.waitForWorkerReady`.
   */
  postInjectionOutputBytes: number;
  /**
   * True once this activation's start command was typed into the login shell (or there was nothing to
   * type). False from each activation until then. Read by `SessionManager` to tell a readiness wait that
   * ended at its cap before the agent started from one that ended with the agent running.
   */
  commandInjected: boolean;
  /** `Date.now()` when `commandInjected` became true; null while it is false. */
  commandInjectedAt: number | null;
  /** `Date.now()` of the latest post-injection output chunk; null until one arrives. */
  lastOutputAt: number | null;
  /** `Date.now()` of the latest input a person wrote (keystroke or panel message); null until one arrives. */
  lastHumanInputAt: number | null;
  /**
   * Set when a person writes to a terminal that is `asking`, and renewed by each further key while it lasts;
   * no notice is typed before it. Null until then.
   */
  answerQuietUntil: number | null;
  /** Called with each post-injection chunk, and with none when the PTY exits. */
  postInjectionOutputWaiters: Set<(chunk?: string) => void>;
  /**
   * MCP token file delivered to this worker (multi-user mode only); null when
   * no token was minted (single-user, or session lacked createdBy). Used to
   * delete the file on exit/kill/delete alongside the in-memory token revoke.
   */
  mcpToken: { filePath: string; username: string } | null;
  /**
   * Prompt file delivered to this worker's shell via the sentinel-injected
   * `claude "$(cat '<path>')"` command -- avoids embedding a
   * long initialPrompt directly on the injected line, which truncates once
   * it exceeds the tty's canonical-mode input buffer. null when no prompt
   * file was written (no initialPrompt, template lacks {{prompt}}, or
   * restart/continue). Used to delete the file on exit/kill alongside the
   * pendingCommand cleanup.
   */
  promptFile: { filePath: string; username: string } | null;
  /**
   * Whether this worker is eligible to receive the session's `initialPrompt`
   * on activation or restart. The terminal-agent counterpart of
   * `InternalEmbeddedAgentWorker.deliverInitialPromptOnActivation` below.
   * Set true only for the session's initial agent worker (created with a
   * non-empty `initialPrompt`); workers added later via the generic
   * add-worker route, or created without a prompt, are never eligible.
   * Persisted via `PersistedAgentWorker.deliverInitialPromptOnActivation`
   * and survives server restart.
   */
  deliverInitialPromptOnActivation: boolean;
  /**
   * In memory only: the current activation typed the session's initial prompt into the terminal.
   * Reset on each activation.
   */
  typedInitialPrompt: boolean;
  /** In memory only: the current activation attached the session's initial prompt to the command. */
  initialPromptAttached: boolean;
  /** In memory only: when the current terminal was spawned; null before the first activation. */
  activatedAt: number | null;
  /**
   * This worker's model override (agent-surface.md Ruling 3), or `null` when no
   * override is set. A worker's override beats its agent definition's own
   * template default; `null` means "live-read the template's own default"
   * (no retroactive effect from later template edits, unlike a set
   * override, which is a copy taken at set time). Persisted via
   * `PersistedAgentWorker.model` and survives server restart, idle
   * eviction, and revival. Merged into the PTY spawn's template vars at
   * `activateAgentWorkerPty` via `buildAgentParameterTemplateVars`.
   */
  model: string | null;
  /**
   * This worker's reasoning-effort override (agent-surface.md Ruling 3), or
   * `null` when no override is set. Same precedence/persistence contract as
   * `model`. Populates the `{{ effort...}}` template variable, NOT
   * `{{ reasoningEffort...}}` -- see `buildAgentParameterTemplateVars`.
   */
  reasoningEffort: string | null;
  /**
   * This worker's console-minted `claude` conversation id, or
   * `null` for a worker that has never had a fresh (non-continue) activation
   * since this field existed. Unlike InternalEmbeddedAgentWorker.sdkSessionId
   * (SDK-assigned, read from an event), THIS id is minted by our own code in
   * `activateAgentWorkerPty` and handed to `claude` via `--session-id` /
   * `--resume` -- it exists so two agent workers sharing a cwd never resolve
   * `claude`'s directory-scoped `-c` to each other's conversation. Persisted
   * via `PersistedAgentWorker.sdkSessionId` and survives server restart,
   * restart-with-same-agent, and revival. Reset to `null` only when the
   * worker's agent is CHANGED on restart (a different CLI may not understand
   * the id) -- see `WorkerLifecycleManager.restartAgentWorker`.
   */
  sdkSessionId: string | null;
}

/**
 * Internal terminal worker with PTY for shell access.
 */
export interface InternalTerminalWorker extends InternalPtyWorkerBase {
  type: 'terminal';
}

/**
 * Internal git-diff worker. Does not use PTY - runs in server process.
 */
export interface InternalGitDiffWorker extends InternalWorkerBase {
  type: 'git-diff';
  baseCommit: string;
  // File watcher and callbacks managed by git-diff-handler.ts
}

/**
 * Internal file-viewer worker. Does not use PTY - runs in server process. It
 * holds no state of its own: the selected path and the expanded directories
 * are client state, and the two read routes are stateless.
 */
export interface InternalFileViewerWorker extends InternalWorkerBase {
  type: 'file-viewer';
}

/**
 * Internal embedded-agent worker. Owns an LLM-loop subprocess (not a PTY) and
 * streams NDJSON events. Deliberately does NOT extend InternalPtyWorkerBase (no
 * PTY, no ActivityDetector), but mirrors the stream fields (outputOffset,
 * epoch, connectionCallbacks, live-handle-or-null) so the WebSocket plumbing
 * can treat "PTY worker or embedded-agent worker" uniformly where it only needs
 * those fields.
 */
export interface InternalEmbeddedAgentWorker extends InternalWorkerBase {
  type: 'embedded-agent';
  embeddedAgentId: string;
  /** Live subprocess handle; null = not activated (mirrors InternalPtyWorkerBase.pty). */
  subprocess: Subprocess<'pipe', 'pipe', 'pipe'> | null;
  /** stdin sink for protocol commands; null when subprocess is null. */
  stdin: FileSink | null;
  activityState: AgentActivityState;
  /** File-absolute byte offset of the NDJSON event log (same semantics as InternalPtyWorkerBase.outputOffset). */
  outputOffset: number;
  /** Incarnation id, same semantics as InternalPtyWorkerBase.epoch. */
  epoch: number;
  connectionCallbacks: Map<string, WorkerCallbacks>;
  /**
   * Whether this worker is eligible to receive the session's `initialPrompt`.
   * One of two mechanisms for the same family: the session's initial
   * agent-kind worker (embedded OR terminal-agent) is eligible; workers
   * added later via the generic add-worker route, or created without a
   * prompt, are never eligible. For this (embedded-agent) worker kind,
   * delivery happens as this worker's first user message once its loop
   * reports `ready`. See `InternalAgentWorker.deliverInitialPromptOnActivation`
   * for the terminal-agent twin, which instead delivers via a
   * sentinel-injected command referencing a prompt file.
   * Persisted via `PersistedEmbeddedAgentWorker.deliverInitialPromptOnActivation`
   * and survives server restart -- unlike `subprocess`/`stdin`, which are
   * always null-on-restore. See `docs/design/embedded-agent-worker.md`
   * "Initial prompt delivery".
   */
  deliverInitialPromptOnActivation: boolean;
  /**
   * The worker's CURRENT Claude Agent SDK session id (SDK engine only; stays
   * `null` for `openai-api` engine workers). Set from the `sdk-session-id`
   * event, emitted on activation and on every SDK-session replacement (e.g.
   * a future re-session) -- last-write-wins, mirroring
   * `subprocess`/`stdin`'s null-when-not-applicable convention. Persisted via
   * `PersistedEmbeddedAgentWorker.sdkSessionId` and survives server restart.
   * See docs/design/embedded-agent-sdk-engine.md §4 "Process lifetime" row.
   *
   * This field's MEANING is wider than its name suggests: it is
   * the provider-side conversation id, which is SDK-assigned (read-only, as
   * described above) for this (embedded `claude-sdk`) worker kind, but
   * console-minted (we assign it) for terminal `agent` workers -- see
   * `InternalAgentWorker.sdkSessionId`, the sibling field for that kind.
   */
  sdkSessionId: string | null;
  /**
   * Compaction's automatic-firing toggle for THIS worker (see
   * docs/design/embedded-agent-worker.md "Compaction"). Per-worker rather
   * than per-definition on purpose: the decision belongs to the conversation
   * in front of the user, so two workers from the same embedded agent may
   * differ. Defaults ON. Persisted via
   * `PersistedEmbeddedAgentWorker.autoCompaction` (`workers.auto_compaction`)
   * and survives server restart.
   */
  autoCompaction: boolean;
  /**
   * epic #1636 Phase 5 PR-2/PR-3a (docs/design/embedded-agent-sdk-engine.md
   * §4.5): this `claude-sdk` worker's own discovery of its project
   * `.mcp.json`, as MERGED across the (up to 3 per activation)
   * `mcp-servers-discovered` reports -- never a plain last-write-wins
   * replacement. Discovery (`main.ts`'s activation-time report, "form (a)")
   * is the sole authority for a PROJECT-scope row's `hash`/`decision`: the
   * SDK's own later reports (`system:init`, or a live `setMcpServers` read)
   * never carry a `pending` or rejected/invalid server, so they cannot
   * re-derive a project row discovery already knows about. Those later
   * reports ARE authoritative for `status` (on any row they name) and for
   * every non-project (`reserved`/`user`/`local`/`connector`) row, which
   * they fully replace on each arrival. A `deny` row for the same
   * `(name, hash)` key overrides a project row's decision to `'denied'`.
   * `undefined` for every `openai-api` worker (no MCP-discovery concept) and
   * for a `claude-sdk` worker that has not yet reported a discovery reading
   * (e.g. never activated). NOT persisted (no DB column) -- transient,
   * rediscovered fresh at every activation, mirroring `subprocess`/`stdin`'s
   * null-when-not-applicable convention. Cleared on activation failure (see
   * `runActivation`'s catch block) so a stale reading from a PRIOR
   * incarnation never survives a failed re-activation. Mirrors
   * `EmbeddedAgentWorker.mcpServers` in `packages/shared/src/types/worker.ts`
   * -- crossing the wire requires `toPublicWorker` (`worker-manager.ts`) to
   * carry this field through.
   */
  mcpServers?: Array<{
    name: string;
    scope: 'project' | 'user' | 'local' | 'reserved' | 'connector';
    hash?: string;
    decision?: 'allowed' | 'denied' | 'pending' | 'rejected-reserved' | 'invalid';
    status?: string;
  }>;
  /**
   * This worker's model override (agent-surface.md Ruling 3), or `null` when
   * no override is set. A worker's override beats its embedded-agent
   * definition's own `provider.model` default; `null` means "live-read the
   * definition's own default" (no retroactive effect from later definition
   * edits, unlike a set override, which is a copy taken at set time). Same
   * precedence/persistence contract as `InternalAgentWorker.model` (the
   * terminal-agent twin). Persisted via `PersistedEmbeddedAgentWorker.model`
   * and survives server restart, idle eviction, and revival. Resolved via
   * `resolveEffectiveModelParams` (`embedded-agent-model-params.ts`), the
   * single writer for Ruling 3's override-beats-default rule for this and
   * `reasoningEffort` below.
   */
  model: string | null;
  /**
   * This worker's reasoning-effort override (agent-surface.md Ruling 3), or
   * `null` when no override is set. Same precedence/persistence contract as
   * `model`. Resolved via `resolveEffectiveModelParams`, same as `model`.
   */
  reasoningEffort: string | null;
  /**
   * This worker's context-window override (agent-surface.md Ruling 4), or
   * `null` when no override is set. UNLIKE `model`/`reasoningEffort` above,
   * this is NOT a simple override-beats-default field: it only has meaning
   * when `model` is also overridden, and it is NEVER inherited from the
   * definition's own `contextWindowTokens` once a model override is active
   * (Ruling 4 "do not inherit"). Resolution logic lives in the dedicated
   * `resolveEffectiveContextWindow` resolver
   * (`embedded-agent-context-window.ts`), not inline here. Persisted via
   * `PersistedEmbeddedAgentWorker.contextWindowTokens` and survives server
   * restart, idle eviction, and revival.
   */
  contextWindowTokens: number | null;
}

/**
 * Union type for PTY-based workers.
 */
export type InternalPtyWorker = InternalAgentWorker | InternalTerminalWorker;

/**
 * Union type for all internal workers.
 */
export type InternalWorker =
  | InternalAgentWorker
  | InternalTerminalWorker
  | InternalGitDiffWorker
  | InternalFileViewerWorker
  | InternalEmbeddedAgentWorker;

/**
 * PTY-backed internal workers (agent, terminal). Positive predicate so callers
 * of PTY-only operations narrow structurally instead of enumerating every
 * non-PTY worker type (git-diff, embedded-agent, ...).
 */
export function isInternalPtyWorker(w: InternalWorker): w is InternalPtyWorker {
  return w.type === 'agent' || w.type === 'terminal';
}

/**
 * Workers exposing the shared append-only stream shape (outputOffset, epoch,
 * connectionCallbacks): PTY workers and embedded-agent workers. Lets the
 * WebSocket layer serve history / fan out output uniformly.
 */
export function isStreamWorker(
  w: InternalWorker
): w is InternalPtyWorker | InternalEmbeddedAgentWorker {
  return w.type === 'agent' || w.type === 'terminal' || w.type === 'embedded-agent';
}

/**
 * What became of a stored notice written to an embedded worker: the process took it into a turn, it exited
 * without taking it, or a stop was requested first and it has exited. Server-internal, never on the wire.
 */
export type WrittenNoticeOutcome = 'taken' | 'exited' | 'stopped';
