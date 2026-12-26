import { useRef, useEffect, useMemo, useState } from 'react';
import type { FieldError } from 'react-hook-form';
import * as v from 'valibot';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';
import type { Element as HastElement, Text as HastText } from 'hast';
import type { JSX } from 'react';
import type { ExtraProps } from 'react-markdown';
import { DEFAULT_COMPACTION_THRESHOLD, EMBEDDED_AGENT_SLASH_COMMANDS } from '@agent-console/shared';
import type {
  PtyNotificationKind,
  EmbeddedAgentServerNotification,
  RestorePreservation,
  EmbeddedAgentWorker,
} from '@agent-console/shared';
import { useEmbeddedAgentWorker } from './hooks/useEmbeddedAgentWorker';
import type { EmbeddedAgentChatEntry } from './embedded-agent-store';
import { RefreshIcon, AlertCircleIcon, CopyIcon, CheckIcon } from '../Icons';
import { MessagePanel } from '../sessions/MessagePanel';
import type { ConnectionStatus } from '../terminal/terminal-contract';
import { UntrustedLink, untrustedUrlTransform } from '../ui/UntrustedMarkdownLink';
import { PreviewPanel } from './PreviewPanel';
import { ContextUsageBar } from './ContextUsageBar';
import { TodoPanel } from './TodoPanel';
import { useEmbeddedAgents } from '../../hooks/useEmbeddedAgents';
import { logger } from '../../lib/logger';
import { updateEmbeddedAgentWorker, setMcpServerPermissions, sendWorkerMessage } from '../../lib/api';
import { copyToClipboard } from '../../lib/clipboard';
import { POSITIVE_INTEGER_MESSAGE } from '../../lib/positive-integer';
import { ContextWindowTokensSchema } from '../../schemas/worktree-form';
import { AgentParameterFields } from '../agents/AgentParameterFields';

/** Entries folded into the collapsed-by-default "Working" accordion. */
type GroupableEntry = Extract<EmbeddedAgentChatEntry, { kind: 'assistant-thinking' | 'tool-call' }>;
/** Entries that always render as top-level transcript rows. */
type OutsideEntry = Exclude<EmbeddedAgentChatEntry, { kind: 'assistant-thinking' | 'tool-call' }>;

interface WorkingGroup {
  /** turnId of this run's entries, used only to detect a turn boundary while extending the run. */
  turnId: string;
  entries: GroupableEntry[];
}

type DisplayItem =
  | { kind: 'entry'; entry: OutsideEntry }
  | { kind: 'working-group'; group: WorkingGroup };

function isGroupable(entry: EmbeddedAgentChatEntry): entry is GroupableEntry {
  return entry.kind === 'assistant-thinking' || entry.kind === 'tool-call';
}

/**
 * Transcript Restore, restore FAILURE form (#1449) -- the D2 sentence
 * ("memory ahead of display"): the persisted transcript could not be
 * reconstructed, but the `claude-sdk` engine's own SDK session may still
 * remember the conversation via its own store (`sdkSessionId` survives the
 * restore catch untouched). States what is true and promises no recovery of
 * the DISPLAY -- the same prohibition the SDK-engine restore-divergence
 * notice and the compaction marker both carry. See the design doc's
 * "Failure form: what it declares, and the D1/D2/Loss derivation rule
 * (#1449)" for the full account.
 *
 * `preservation` (R4, #1447 stage 4) conditions the copy so the banner never
 * claims what did not happen -- see the design doc's "The client's exact
 * copy, both directions". `undefined` is the wire-compat fallback: a
 * pre-stage-4 server never sends `preservation`, so today's unconditional
 * copy renders unchanged.
 */
function getRestoreDivergedD2Message(
  preservation: RestorePreservation | undefined,
): string {
  switch (preservation) {
    case 'in-band':
      // R1's PRIMARY path: the transcript IS the display, still shown
      // above -- there is no separate "copy" to reference.
      return "This worker's earlier conversation is still shown above. The agent does not carry it forward from here, but it may still remember it independently.";
    case 'sidecar':
      // R1's FALLBACK path, and the best-effort rename succeeded.
      return "This worker's earlier conversation could not be restored for display, but the agent may still remember it, and a diagnostic copy of the record has been preserved.";
    case 'lost':
      // The fallback path ran AND the rename itself failed -- nothing was
      // preserved anywhere, so no diagnostic-copy claim.
      return "This worker's earlier conversation could not be restored for display, but the agent may still remember it.";
    case undefined:
      return "This worker's earlier conversation could not be restored for display, but the agent may still remember it. A diagnostic copy of the record has been preserved.";
  }
}

/**
 * Transcript Restore, restore FAILURE form (#1449) -- the Loss sentence
 * ("both gone"): reachable for an `openai-api` engine restore failure
 * (reconstruction from the log IS that engine's memory, so a failure there
 * is symmetric loss) and for a `claude-sdk` restore failure whose SDK resume
 * ALSO failed. The D2-vs-Loss branch DECISION is engine-dependent (see
 * `restoreLoss`/`restoreDivergedD2` below); the wording itself never
 * branches on engine, only on `preservation` (R4, #1447 stage 4) -- see the
 * design doc's "The client's exact copy, both directions".
 */
function getRestoreLossMessage(preservation: RestorePreservation | undefined): string {
  switch (preservation) {
    case 'in-band':
      // R1's PRIMARY path: the transcript IS the display, still shown above.
      return "This worker's earlier conversation is still shown above. This turn starts fresh.";
    case 'sidecar':
      // R1's FALLBACK path, and the best-effort rename succeeded.
      return "This worker's earlier conversation could not be restored — a diagnostic copy of the record has been preserved. This turn starts fresh.";
    case 'lost':
      // The fallback path ran AND the rename itself failed -- the
      // diagnostic-copy clause is dropped, nothing was preserved anywhere.
      return "This worker's earlier conversation could not be restored. This turn starts fresh.";
    case undefined:
      return "This worker's earlier conversation could not be restored — a diagnostic copy of the record has been preserved. This turn starts fresh.";
  }
}

/**
 * A finalized assistant-message with no text is an iteration that only
 * emitted tool calls -- there is nothing to show, so it must not render as
 * an empty chat bubble. A still-streaming empty assistant-message is kept:
 * it is the container the typing-cursor pulse renders inside while text is
 * still arriving, so suppressing it would hide the in-progress indicator.
 */
function isSuppressedEmptyAssistantMessage(entry: EmbeddedAgentChatEntry): boolean {
  return entry.kind === 'assistant-message' && !entry.streaming && entry.text.trim() === '';
}

/**
 * Derived view: two passes over entries.
 *
 * 1. Suppress finalized-empty assistant-message entries (see
 *    isSuppressedEmptyAssistantMessage) -- they carry no content and must
 *    not fragment the grouping below.
 * 2. Walk the reduced list once, coalescing RUNS of consecutive groupable
 *    (assistant-thinking / tool-call) entries into one WorkingGroup each. A
 *    run closes as soon as a non-groupable entry appears or the turnId
 *    changes between consecutive groupable entries; the next groupable
 *    entry starts a new run. A single turn therefore produces one Working
 *    block per tool-use iteration, not one block for the whole turn -- an
 *    intermediate assistant-message between two rounds of tool activity
 *    closes the first run and starts a second one, and both render at their
 *    chronological position, unchanged from the raw entries order.
 *
 * Suppression must run before grouping: if a finalized-empty
 * assistant-message was the only thing separating two groupable runs, its
 * removal makes those runs directly adjacent, and they must merge into a
 * single Working block -- the empty message was never meaningful content,
 * so it should never have fragmented the grouping.
 */
function buildDisplayItems(entries: EmbeddedAgentChatEntry[]): DisplayItem[] {
  const reduced = entries.filter((entry) => !isSuppressedEmptyAssistantMessage(entry));

  const items: DisplayItem[] = [];
  let openGroup: WorkingGroup | null = null;
  for (const entry of reduced) {
    if (isGroupable(entry)) {
      if (openGroup && openGroup.turnId === entry.turnId) {
        openGroup.entries.push(entry);
      } else {
        openGroup = { turnId: entry.turnId, entries: [entry] };
        items.push({ kind: 'working-group', group: openGroup });
      }
      continue;
    }
    openGroup = null;
    items.push({ kind: 'entry', entry });
  }
  return items;
}

interface EmbeddedAgentWorkerViewProps {
  sessionId: string;
  workerId: string;
  /** `EmbeddedAgentWorker.embeddedAgentId` -- looked up against the embedded-agent registry (`useEmbeddedAgents`) for `compaction`. Undefined only defensively (every embedded-agent worker carries one). */
  embeddedAgentId?: string;
  /**
   * `EmbeddedAgentWorker.autoCompaction` -- the toggle's SERVER value, which
   * is what the control renders. Deliberately a prop rather than local state:
   * the server broadcasts the change back as a session update, so the client
   * follows it instead of holding its own opinion. Undefined only
   * defensively (every embedded-agent worker carries one).
   */
  autoCompaction?: boolean;
  /**
   * `EmbeddedAgentWorker.contextWindowTokens` -- the worker's EFFECTIVE
   * context-window denominator, composed server-side (agent-surface.md
   * Ruling 4). Deliberately a prop sourced from the worker's own wire
   * field, NOT looked up from the embedded-agent definition registry --
   * see #1556. Undefined means no denominator is configured (indeterminate
   * gauge).
   */
  contextWindowTokens?: number;
  /**
   * `EmbeddedAgentWorker.model` -- the worker's EFFECTIVE model, resolved
   * server-side (agent-surface.md Phase 3). Same discipline as
   * `contextWindowTokens` above: a prop sourced from the worker's own wire
   * field, never looked up client-side against the definition registry.
   * Absent means UNKNOWN (never "the definition default"), and the
   * model/effort control disables its writes rather than render a guess --
   * same as the compaction toggle's own unknown-value handling.
   */
  model?: string;
  /**
   * `EmbeddedAgentWorker.reasoningEffort` -- the worker's EFFECTIVE
   * reasoning effort, resolved by the same server-side writer as `model`
   * above. `null` means no effort override is in effect. Undefined only
   * defensively, mirroring `autoCompaction`'s doc comment: every
   * embedded-agent worker carries this field.
   */
  reasoningEffort?: string | null;
  /**
   * `EmbeddedAgentWorker.hasParameterOverride` -- whether ANY of the
   * worker's model/effort/window overrides is set, computed server-side.
   * Drives the "override" badge; the effective `model`/`reasoningEffort`
   * values above read the same whether they came from an override or the
   * definition default, so this is the only client-visible signal that
   * distinguishes the two.
   */
  hasParameterOverride?: boolean;
  /**
   * `EmbeddedAgentWorker.mcpServers` -- the `claude-sdk` engine's own MCP
   * discovery/permission rows for this worker (epic #1636 Phase 5 PR-3b),
   * sourced from the worker's own wire field. Absent on every `openai-api`
   * worker and on a `claude-sdk` worker that has never activated; an empty
   * array means the worker activated and its `.mcp.json` declared no
   * project servers.
   */
  mcpServers?: EmbeddedAgentWorker['mcpServers'];
  onStatusChange?: (status: ConnectionStatus) => void;
}

export function EmbeddedAgentWorkerView({
  sessionId,
  workerId,
  embeddedAgentId,
  autoCompaction,
  contextWindowTokens,
  model,
  reasoningEffort,
  hasParameterOverride,
  mcpServers,
  onStatusChange,
}: EmbeddedAgentWorkerViewProps) {
  const {
    status,
    entries,
    activityState,
    workerError,
    contextUsage,
    restoring,
    restoredMessageCount,
    sdkResumed,
    restoreFailed,
    preservation,
    currentExit,
    mcpDiscovery,
    lastMcpApply,
    sendUserMessage,
    cancel,
    restart,
    retry,
    dismissError,
  } = useEmbeddedAgentWorker({ sessionId, workerId });

  const { embeddedAgents } = useEmbeddedAgents();
  const embeddedAgentDefinition = useMemo(
    () => embeddedAgents.find((a) => a.id === embeddedAgentId),
    [embeddedAgents, embeddedAgentId],
  );
  const compactionThreshold =
    embeddedAgentDefinition?.compaction?.threshold ?? DEFAULT_COMPACTION_THRESHOLD;

  // The toggle writes through REST and then follows the server's value
  // (which arrives as a session-updated broadcast). This flag only disables
  // the control while a write is in flight, so a double-click cannot queue a
  // second PATCH; it deliberately does NOT hold an optimistic value, which
  // would show a state the server may have rejected.
  const [togglePending, setTogglePending] = useState(false);
  const handleAutoCompactionChange = async (enabled: boolean): Promise<void> => {
    setTogglePending(true);
    try {
      await updateEmbeddedAgentWorker(sessionId, workerId, { autoCompaction: enabled });
    } catch (err) {
      logger.error('Failed to update auto-compaction', err);
    } finally {
      setTogglePending(false);
    }
  };

  // Model/effort override control (agent-surface.md Phase 3). Closed by
  // default; the disclosure toggle itself is a local-only UI flag, never
  // written to the server.
  const [paramsOpen, setParamsOpen] = useState(false);
  // Same in-flight discipline as `togglePending` above: disables the
  // control while a write is outstanding, holds no optimistic value.
  const [paramsPending, setParamsPending] = useState(false);

  // Draft fields for the "Model" / "Reasoning effort" / "Context window"
  // inputs, seeded from the EFFECTIVE props and re-synced whenever those
  // props change -- the React "adjusting state when a prop changes" pattern
  // (comparing a remembered previous value during render and calling
  // setState synchronously, NOT a useEffect; see frontend.md's "Avoid
  // useEffect" table). A useEffect-based sync would run one render late,
  // letting a stale draft flash briefly after every server-driven update;
  // this form applies within the same render that observed the change.
  // The re-sync matters because the server is what actually moves these
  // values (a successful PATCH round-trips back as a session-updated
  // broadcast, exactly like the compaction toggle above) -- the draft must
  // track that, not keep echoing whatever the user last typed here.
  const effectiveParamsKey = `${model ?? ''}|${reasoningEffort ?? ''}|${contextWindowTokens ?? ''}`;
  const [seededParamsKey, setSeededParamsKey] = useState(effectiveParamsKey);
  const [draftModel, setDraftModel] = useState(model ?? '');
  const [draftReasoningEffort, setDraftReasoningEffort] = useState(reasoningEffort ?? '');
  const [draftContextWindowTokens, setDraftContextWindowTokens] = useState<number | undefined>(
    contextWindowTokens,
  );
  if (effectiveParamsKey !== seededParamsKey) {
    setSeededParamsKey(effectiveParamsKey);
    setDraftModel(model ?? '');
    setDraftReasoningEffort(reasoningEffort ?? '');
    setDraftContextWindowTokens(contextWindowTokens);
  }

  const paramsSummaryModel = model ?? 'unknown';
  const paramsSummaryEffort =
    reasoningEffort === null ? 'none' : reasoningEffort === undefined ? 'unknown' : reasoningEffort;
  // Disables both write actions and the fields themselves: a write with an
  // unknown effective model would have nothing meaningful to diff against,
  // and "Use agent default" would silently target whatever model happens to
  // be in effect (agent-surface.md Ruling 4's exact hazard, restated at this
  // gate).
  const paramsControlsDisabled = paramsPending || model === undefined;

  // `draftContextWindowTokens` is `undefined` for a blank field, which is
  // valid (Apply then sends `contextWindowTokens: null`) -- only a DEFINED
  // value has to clear `ContextWindowTokensSchema`. This reuses the single
  // named writer of the rule (`schemas/worktree-form.ts`, also applied by
  // `CreateWorktreeForm` and `AddAgentWorkerMenu`) rather than re-deriving
  // it a fourth time, because it is the identical fact the server's own
  // `UpdateEmbeddedAgentWorkerRequestSchema` enforces for this field: a
  // rejected value would otherwise reach the PATCH, 400, and surface
  // nothing to the user beyond a console `logger.error`.
  const contextWindowTokensInvalid =
    draftContextWindowTokens !== undefined &&
    !v.safeParse(ContextWindowTokensSchema, draftContextWindowTokens).success;
  const contextWindowTokensError: FieldError | undefined = contextWindowTokensInvalid
    ? { type: 'validate', message: POSITIVE_INTEGER_MESSAGE }
    : undefined;

  const handleApplyParams = async (): Promise<void> => {
    const trimmedModel = draftModel.trim();
    if (trimmedModel === '' || contextWindowTokensInvalid) return;
    setParamsPending(true);
    try {
      await updateEmbeddedAgentWorker(sessionId, workerId, {
        model: trimmedModel,
        contextWindowTokens: draftContextWindowTokens ?? null,
        reasoningEffort: draftReasoningEffort.trim() === '' ? null : draftReasoningEffort.trim(),
      });
    } catch (err) {
      logger.error('Failed to update model/effort override', err);
    } finally {
      setParamsPending(false);
    }
  };

  const handleUseAgentDefault = async (): Promise<void> => {
    setParamsPending(true);
    try {
      // No `contextWindowTokens` key: clearing the model clears the window
      // by construction (Ruling 4, `UpdateEmbeddedAgentWorkerBody`'s
      // `{ model: null }` branch) -- sending one here would be rejected at
      // the wire.
      await updateEmbeddedAgentWorker(sessionId, workerId, { model: null, reasoningEffort: null });
    } catch (err) {
      logger.error('Failed to reset model/effort override', err);
    } finally {
      setParamsPending(false);
    }
  };

  // MCP servers disclosure (epic #1636 Phase 5 PR-3b). Closed by default,
  // same local-only UI flag discipline as `paramsOpen` above.
  const [mcpOpen, setMcpOpen] = useState(false);
  // Same in-flight discipline as `togglePending`/`paramsPending` above: no
  // optimistic decision flip is ever applied locally -- the buttons stay
  // disabled until the server's broadcast `mcpServers` prop (or a
  // `mcp-servers-applied` event) naturally updates.
  const [mcpPending, setMcpPending] = useState(false);
  // Local inline error surface for a failed decision POST -- NOT the
  // snapshot's global `workerError` (that is server/WS-driven connection
  // state, unrelated to this per-action REST call). Cleared at the start of
  // every new attempt.
  const [mcpError, setMcpError] = useState<string | null>(null);

  const handleMcpDecision = async (name: string, hash: string, decision: 'allow' | 'deny'): Promise<void> => {
    setMcpPending(true);
    setMcpError(null);
    try {
      await setMcpServerPermissions(sessionId, workerId, { name, hash, decision });
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : 'Failed to record the MCP server decision');
      logger.error('Failed to record MCP server decision', err);
    } finally {
      setMcpPending(false);
    }
  };

  const handleMcpAllowAllPending = async (): Promise<void> => {
    setMcpPending(true);
    setMcpError(null);
    try {
      await setMcpServerPermissions(sessionId, workerId, { all: true });
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : 'Failed to record the MCP server decision');
      logger.error('Failed to record MCP server decisions (allow all pending)', err);
    } finally {
      setMcpPending(false);
    }
  };

  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to the newest entry. Component-scoped DOM interaction is an
  // accepted useEffect use per frontend.md ("Avoid useEffect" table).
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  // Bridge the store's connection status up to the parent's shared status
  // bar, mirroring TerminalAdapter's StatusCallbackBridge pattern -- the
  // status lives in an external store, so a parent notification is a
  // component-scoped side effect, not derivable state.
  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  const isTurnActive = activityState === 'active';

  // `claude-sdk` engine workers restore their live SDK session by resuming
  // it (R1, see docs/design/embedded-agent-sdk-engine.md §4.3), not by being
  // handed the reconstruction the generic banner below describes -- so that
  // banner is still only accurate for `openai-api` engine workers. `engine` is
  // genuinely three-valued here ('openai-api' / 'claude-sdk' / unresolved),
  // where "unresolved" covers both the registry still loading and a
  // dangling/unmatched embeddedAgentId -- so the generic banner uses an
  // explicit positive `=== 'openai-api'` check rather than `!isSdkEngine`.
  // Negating a two-valued check collapses "confirmed openai-api" and
  // "unresolved" into the same branch, which would show the openai-api-only
  // claim while the engine is still unknown.
  const isSdkEngine = embeddedAgentDefinition?.engine === 'claude-sdk';
  const isOpenaiApiEngine = embeddedAgentDefinition?.engine === 'openai-api';
  // Engine-aware slash commands (#1572): the composer must never offer (or
  // silently forward) a command the engine doesn't actually honour. Empty
  // while the engine hasn't resolved yet -- same "don't render a possibly-
  // wrong state before the engine is known" caution as the notices above.
  const slashCommands = embeddedAgentDefinition
    ? EMBEDDED_AGENT_SLASH_COMMANDS[embeddedAgentDefinition.engine]
    : [];
  // `restoredMessageCount` is not reset to null when `restoring` flips
  // false (see its doc comment in embedded-agent-store.ts), so this is a
  // reliable "this activation/incarnation restored a non-empty prior
  // transcript" signal, decoupled from the transient restoring state.
  const hadPriorTranscriptThisIncarnation =
    restoredMessageCount !== null && restoredMessageCount > 0;
  // R1: `sdkResumed` is THREE-valued -- `undefined` means "this engine has
  // no such concept" (every `openai-api` worker, and a `claude-sdk` worker
  // before its first restore-info), `false` means "this incarnation's SDK
  // session did not resume" -- the OUTCOME, never an attempt or an intent;
  // the route list lives with the wire type in `@agent-console/shared`'s
  // `types/session.ts`. Only the latter may show the notice, so this
  // is an explicit `=== false`, never `!sdkResumed`: the negation would
  // collapse the two and put a permanent false warning on every
  // `openai-api` worker. Same trap as the engine discriminant above, which
  // is why both are written positively.
  const sdkResumeFailed = sdkResumed === false;

  // Transcript Restore, restore FAILURE form (#1449). `restoreFailed` states
  // WHAT HAPPENED; the direction (D2 vs Loss) is derived here from engine +
  // `sdkResumed`, per the design doc's "Failure form: what it declares, and
  // the D1/D2/Loss derivation rule (#1449)":
  //   claude-sdk, sdkResumed !== false (true or still-unsettled `undefined`,
  //     the optimistic window before the resume outcome is known) -> D2
  //   claude-sdk, sdkResumed === false (the resume ALSO failed)        -> Loss
  //   openai-api (no resume concept at all)                            -> Loss
  //
  // Deliberately gated on the CONFIRMED `isOpenaiApiEngine`/`isSdkEngine`
  // checks above, not `!isSdkEngine` -- the same three-valued-engine trap the
  // generic openai-api banner and the SDK-engine divergence notice above
  // already avoid. `!isSdkEngine` is true both for a confirmed openai-api
  // worker AND for the still-unresolved window (registry loading, or a
  // dangling/unmatched embeddedAgentId), so it would show the Loss sentence
  // before the engine is even known -- possibly the wrong direction, if the
  // engine turns out to be claude-sdk with a live resume. Neither banner
  // renders until the engine resolves, exactly like the two notices above.
  const restoreDivergedD2 = restoreFailed && isSdkEngine && sdkResumed !== false;
  const restoreLoss = restoreFailed && (isOpenaiApiEngine || (isSdkEngine && sdkResumed === false));

  const displayItems = useMemo(() => buildDisplayItems(entries), [entries]);

  // MCP servers disclosure summary (epic #1636 Phase 5 PR-3b). Counts ONLY
  // `scope === 'project'` rows -- reserved/user/local/connector rows are
  // read-only informational lines in the body, never part of this
  // three-way count. `rejected-reserved`/`invalid` project rows are
  // deliberately excluded from all three counters (they are neither
  // allowed, pending, nor denied).
  const mcpProjectServers = mcpServers?.filter((s) => s.scope === 'project') ?? [];
  const mcpOtherServers = mcpServers?.filter((s) => s.scope !== 'project') ?? [];
  const mcpPendingCount = mcpProjectServers.filter((s) => s.decision === 'pending').length;
  const mcpAllowedCount = mcpProjectServers.filter((s) => s.decision === 'allowed').length;
  const mcpDeniedCount = mcpProjectServers.filter((s) => s.decision === 'denied').length;

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-slate-900">
      <div className="px-4 py-2 bg-slate-800/60 border-b border-slate-700 text-gray-400 text-xs shrink-0">
        This is an experimental Embedded Agent.
      </div>

      {/* Persistent, non-dismissable transcript-restore notice (Transcript
          Restore #1123). This is a permanent fixture of the view, not a
          toast -- it has no close button. Only accurate for `openai-api`
          engine workers, whose live conversation IS reconstructed from the
          persisted transcript on revival -- gated on the confirmed
          `=== 'openai-api'` check, not `!isSdkEngine`, so it makes no claim
          while the engine is still unresolved (registry loading, or a
          dangling/unmatched embeddedAgentId). */}
      {isOpenaiApiEngine && (
        <div className="px-4 py-2 bg-amber-900/20 border-b border-amber-700/40 text-amber-200 text-xs shrink-0">
          Conversation is restored automatically after a worker or server restart; it only resets if the
          saved transcript can't be recovered.
        </div>
      )}

      {/* SDK-engine restore-divergence notice. POLARITY INVERTED BY R1
          (#1410): this was shown on EVERY `claude-sdk` restore, as a standing
          confession that the live session started fresh. R1 resumes the
          session, so a successful restore now shows nothing -- the
          conversation genuinely did continue -- and this survives only as the
          fallback confession, for the case where a resume was attempted and
          did not take. Porting the old unconditional rule forward would put a
          permanent false warning on every successful resume; see
          docs/design/embedded-agent-sdk-engine.md §4.3's polarity table and
          its correction trail. The wording states what is true and promises
          no recovery -- the same prohibition the compaction marker carries. */}
      {isSdkEngine && hadPriorTranscriptThisIncarnation && sdkResumeFailed && (
        <div className="px-4 py-2 bg-amber-900/20 border-b border-amber-700/40 text-amber-200 text-xs shrink-0">
          This worker's earlier conversation could not be carried over — the messages above are a
          record of what was said, not something the agent currently remembers. This turn starts fresh.
        </div>
      )}

      {/* Transcript Restore, restore FAILURE forms (#1449, extended #1447
          stage 4 R3/R4). Persistent, non-dismissable, same visual family as
          the two notices above -- this declares a restore ATTEMPT that
          threw, the opposite direction from the D1 notice immediately above
          (display-ahead-of-memory): D2 is memory-ahead-of-display, Loss is
          both gone. See the `restoreDivergedD2`/`restoreLoss` derivation
          comment above and the design doc's "Failure form: what it
          declares, and the D1/D2/Loss derivation rule (#1449)" for the full
          account.

          Structurally mutually exclusive with the D1 notice above, on BOTH
          of R1's routes -- re-derived for R3, which changed what survives
          on the primary route: `applyRestoreFailure` (embedded-agent-store.ts)
          unconditionally clears `restoredMessageCount` back to null on
          EVERY accepted failure form, whether or not this epoch bumped.
          `hadPriorTranscriptThisIncarnation` -- and therefore the D1
          notice's gate -- is therefore false by the time either banner
          below can render, on the fallback (epoch-bump) route exactly as
          before AND on the primary (no-epoch-bump) route the fallback-only
          reasoning above did not cover. Pinned by
          EmbeddedAgentWorkerView.test.tsx's "#1449 restore-failure notice"
          suite rather than left as an assumption -- see that suite's
          "mutual exclusivity" tests (rewritten for R3 to cover both
          routes). */}
      {restoreDivergedD2 && (
        <div className="px-4 py-2 bg-amber-900/20 border-b border-amber-700/40 text-amber-200 text-xs shrink-0">
          {getRestoreDivergedD2Message(preservation)}
        </div>
      )}
      {restoreLoss && (
        <div className="px-4 py-2 bg-amber-900/20 border-b border-amber-700/40 text-amber-200 text-xs shrink-0">
          {getRestoreLossMessage(preservation)}
        </div>
      )}

      {workerError && (
        <div
          role="alert"
          className="px-4 py-2 bg-red-900/30 border-b border-red-700/50 text-red-200 text-sm shrink-0 flex items-center justify-between gap-3"
        >
          <span className="flex items-center gap-2">
            <AlertCircleIcon className="w-4 h-4 shrink-0" />
            {workerError.message}
          </span>
          {workerError.code === 'ACTIVATION_FAILED' ? (
            <button onClick={retry} className="btn btn-primary text-xs shrink-0">
              Retry
            </button>
          ) : (
            <button onClick={dismissError} className="text-red-300 hover:text-white text-xs shrink-0">
              Dismiss
            </button>
          )}
        </div>
      )}

      {/* Transient loading indicator (#1123/#1205). Wording is deliberately
          engine-neutral -- must not use "conversation"/"restoring" or any
          other memory-continuity word, since this same string renders for
          both openai-api (whose live session really is reconstructed, see
          the generic banner above) and claude-sdk (whose live session is
          NOT reconstructed, see the divergence notice above) workers. This
          block only reports that prior transcript content is loading into
          the display, not a claim about session continuity -- no per-engine
          branch here, on purpose: see EmbeddedAgentWorkerView.test.tsx's
          "SDK-engine restore-divergence notice" suite for the reasoning. */}
      {restoring && restoredMessageCount !== null && (
        <div className="px-4 py-2 bg-slate-800/60 border-b border-slate-700 text-gray-400 text-xs shrink-0 flex items-center gap-2">
          <span
            className="inline-block w-1.5 h-3 bg-gray-500 animate-pulse align-middle"
            aria-hidden="true"
          />
          Loading {restoredMessageCount} previous message
          {restoredMessageCount === 1 ? '' : 's'}...
        </div>
      )}

      <div ref={listRef} data-testid="transcript" className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
        {entries.length === 0 && (
          <div className="text-gray-500 text-sm">No messages yet. Say hello to get started.</div>
        )}
        {displayItems.map((item) =>
          item.kind === 'working-group' ? (
            <WorkingAccordion key={item.group.entries[0].key} group={item.group} />
          ) : (
            <ChatEntryRow
              key={item.entry.key}
              entry={item.entry}
              contextWindowTokens={contextWindowTokens}
            />
          ),
        )}
      </div>

      {/* R1 (#1455): the Restart affordance for a currently-exited worker,
          driven by CURRENT state (`currentExit`), never by scanning the
          transcript for the last `exited` row -- see the store's
          `currentExit` doc comment. A sibling of the transcript, not a
          per-row control: every `exited` row above is a pure historical
          fact with no affordance of its own, evicted or not, so there is
          exactly one place this action can ever render, and it renders
          only while the worker is ACTUALLY in this state right now. An
          evicted worker gets no element here either -- its row already
          says sending a message resumes it, so a duplicate manual action
          would be redundant. */}
      {currentExit !== null && currentExit.reason !== 'evicted' && (
        <div className="px-4 py-2 bg-slate-800/60 border-t border-slate-700 text-sm text-gray-400 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <span>Agent process exited{currentExit.code !== null ? ` (code: ${currentExit.code})` : ''}.</span>
            <button
              onClick={restart}
              className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-gray-200"
            >
              <RefreshIcon className="w-3.5 h-3.5" />
              Restart
            </button>
          </div>
          {currentExit.stderrTail !== undefined && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-gray-400">Show process output</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-xs">
                {currentExit.stderrTail}
              </pre>
            </details>
          )}
        </div>
      )}

      {/* Compaction chrome: the usage bar and the auto-compaction toggle --
          siblings inserted between the transcript and MessagePanel, never
          inside MessagePanel (shared with PTY workers, stays
          worker-type-agnostic). See docs/design/embedded-agent-worker.md
          "Compaction" § UI.

          The soft/hard threshold banners that used to live here are gone
          with the manual-handoff CTA they existed to point at: automatic
          compaction is the toggle below, and manual compaction is a request
          made to the agent in the message box. */}
      <ContextUsageBar
        contextWindowTokens={contextWindowTokens}
        contextUsage={contextUsage}
        threshold={compactionThreshold}
      />

      {/* The wording never names an engine or a mechanism (§3.1's no-leak
          principle): from here it is one feature, however differently the
          two engines implement it.

          `checked` is the server's value and nothing else. The client
          deliberately does NOT substitute the ON default when the value is
          unknown: that default is the server's (`workers.auto_compaction NOT
          NULL DEFAULT 1`), and re-implementing it here would give one fact
          two sources -- so a field that went missing at the wire would render
          as a confident ON and look completely normal. That is the exact
          failure shape Gap-Scan Q10 exists for, and this PR already hit one
          instance of it at a different gate.

          An unknown value therefore disables the control rather than
          displaying a guess, which also stops a click from PATCHing a value
          derived from one. */}
      <label className="px-4 py-1.5 shrink-0 flex items-center gap-2 text-xs text-gray-400 border-t border-slate-800">
        <input
          type="checkbox"
          checked={autoCompaction === true}
          disabled={togglePending || autoCompaction === undefined}
          onChange={(e) => void handleAutoCompactionChange(e.target.checked)}
          className="accent-blue-600 disabled:opacity-50"
        />
        <span>Compact automatically when the context fills up</span>
      </label>

      {/* Model/effort override control (agent-surface.md Phase 3). A
          `<button aria-expanded>` disclosure rather than a `<details>`
          element: the transcript's own accordion-count pins are scoped to
          `data-testid="transcript"`, so a chrome-level `<details>` here
          would not move those counts -- the reason to keep this a button
          is to keep chrome and transcript disclosures distinguishable,
          not that the tests would break. `aria-expanded` on a real button
          is also the more accessible shape for a toggle that isn't
          disclosing document content.

          The wording never names an engine or a mechanism, same as the
          compaction toggle above: an Architect ruling (after a measured SDK
          probe) established both parameters apply live on both engines, so
          this is one uniform control regardless of which engine the worker
          runs on. */}
      <div className="border-t border-slate-800 shrink-0 text-xs text-gray-400">
        <button
          type="button"
          aria-expanded={paramsOpen}
          onClick={() => setParamsOpen((open) => !open)}
          className="w-full px-4 py-1.5 flex items-center gap-2 text-left hover:bg-slate-800/60"
        >
          <span>Model and effort:</span>
          <span className="text-gray-300">{paramsSummaryModel}</span>
          <span className="text-gray-600">/</span>
          <span className="text-gray-300">{paramsSummaryEffort}</span>
          {hasParameterOverride === true && (
            <span className="px-1 py-0.5 rounded bg-blue-900 text-blue-300 text-[10px] uppercase tracking-wide">
              override
            </span>
          )}
        </button>
        {paramsOpen && (
          <div className="px-4 pb-2 flex items-center gap-2 flex-wrap">
            <AgentParameterFields
              selection={embeddedAgentId ? { kind: 'embedded', embeddedAgentId } : undefined}
              model={draftModel}
              reasoningEffort={draftReasoningEffort}
              contextWindowTokens={draftContextWindowTokens}
              onModelChange={setDraftModel}
              onReasoningEffortChange={setDraftReasoningEffort}
              onContextWindowTokensChange={setDraftContextWindowTokens}
              contextWindowTokensError={contextWindowTokensError}
              disabled={paramsControlsDisabled}
            />
            <button
              type="button"
              onClick={() => void handleApplyParams()}
              disabled={paramsControlsDisabled || draftModel.trim() === '' || contextWindowTokensInvalid}
              className="text-xs px-2 py-1 rounded bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => void handleUseAgentDefault()}
              disabled={paramsControlsDisabled}
              className="text-xs px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-gray-200"
            >
              Use agent default
            </button>
          </div>
        )}
      </div>

      {/* MCP servers disclosure (epic #1636 Phase 5 PR-3b). Same
          `<button aria-expanded>` disclosure discipline as "Model and
          effort" above -- kept to keep chrome and transcript disclosures
          distinguishable, not because a `<details>` here would move any
          test's count (those pins are scoped to the transcript's own test
          id). `claude-sdk` ONLY: `openai-api` has no MCP discovery/
          permission concept. */}
      {isSdkEngine && (
        <div className="border-t border-slate-800 shrink-0 text-xs text-gray-400">
          <button
            type="button"
            aria-expanded={mcpOpen}
            onClick={() => setMcpOpen((open) => !open)}
            className="w-full px-4 py-1.5 flex items-center gap-2 text-left hover:bg-slate-800/60"
          >
            <span>MCP servers:</span>
            {mcpServers === undefined ? (
              <span className="text-gray-300">not discovered yet (activates with the agent)</span>
            ) : mcpProjectServers.length === 0 ? (
              <span className="text-gray-300">none declared in .mcp.json</span>
            ) : (
              <>
                <span className="text-gray-300">
                  {mcpAllowedCount} allowed / {mcpPendingCount} pending / {mcpDeniedCount} denied
                </span>
                {mcpPendingCount > 0 && (
                  <span className="px-1 py-0.5 rounded bg-blue-900 text-blue-300 text-[10px] uppercase tracking-wide">
                    needs a decision
                  </span>
                )}
              </>
            )}
          </button>
          {mcpOpen && mcpServers !== undefined && (
            <div className="px-4 pb-2 space-y-1">
              {mcpProjectServers.map((server) => (
                <div key={server.name} className="flex items-center gap-2 flex-wrap">
                  <span className="text-gray-200">{server.name}</span>
                  <span
                    className="text-gray-500"
                    title={server.hash}
                  >
                    {server.hash ? server.hash.slice(0, 8) : '-'}
                  </span>
                  <span className="text-gray-400">{server.decision}</span>
                  <span className="text-gray-500">{server.status ?? 'not running'}</span>
                  {(server.decision === 'pending' || server.decision === 'allowed' || server.decision === 'denied') && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleMcpDecision(server.name, server.hash ?? '', 'allow')}
                        disabled={mcpPending || server.hash === undefined || server.decision === 'allowed'}
                        className="text-xs px-2 py-0.5 rounded bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white"
                      >
                        Allow
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleMcpDecision(server.name, server.hash ?? '', 'deny')}
                        disabled={mcpPending || server.hash === undefined || server.decision === 'denied'}
                        className="text-xs px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-gray-200"
                      >
                        Deny
                      </button>
                    </>
                  )}
                  {server.decision === 'rejected-reserved' && (
                    <span className="text-amber-400">
                      reserved name -- a project server cannot be called `agent-console` or `console`
                    </span>
                  )}
                  {server.decision === 'invalid' && (
                    <span className="text-amber-400">invalid entry in .mcp.json</span>
                  )}
                </div>
              ))}
              {mcpPendingCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMcpAllowAllPending()}
                  disabled={mcpPending}
                  className="text-xs px-2 py-1 rounded bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white"
                >
                  Allow all pending
                </button>
              )}
              {mcpOtherServers.map((server) => (
                <div key={server.name} className="flex items-center gap-2 text-gray-500">
                  <span>{server.name}</span>
                  <span>{server.status ?? '-'}</span>
                </div>
              ))}
              {mcpDiscovery?.mcpJsonError !== undefined && (
                <div className="text-amber-400">
                  the worktree's .mcp.json could not be read: {mcpDiscovery.mcpJsonError}
                </div>
              )}
              {mcpDiscovery?.userLocalNamesUnavailable === true && (
                <div className="text-amber-400">
                  your own ~/.claude.json could not be read; user/local servers will be reported as unexpected
                </div>
              )}
              {lastMcpApply !== null && (
                <div className="text-gray-500">
                  {lastMcpApply.applied ? (
                    <span>applied to the running agent</span>
                  ) : (
                    <span>
                      recorded; applies at the next activation
                      {lastMcpApply.reason !== undefined && <span> ({lastMcpApply.reason})</span>}
                    </span>
                  )}
                  {lastMcpApply.errors !== undefined && (
                    <div>
                      {Object.entries(lastMcpApply.errors).map(([name, error]) => (
                        <div key={name}>
                          {name}: {error}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {mcpError !== null && <div className="text-red-300">{mcpError}</div>}
            </div>
          )}
        </div>
      )}

      <TodoPanel entries={entries} />

      <MessagePanel
        sessionId={sessionId}
        targetWorkerId={workerId}
        newMessage={null}
        onSend={async (content, files) => {
          if (files && files.length > 0) {
            await sendWorkerMessage(sessionId, workerId, content, files);
          } else {
            await sendUserMessage(content);
          }
        }}
        onEscape={cancel}
        slashCompletionEnabled={true}
        slashCommands={slashCommands}
        attachmentsEnabled={true}
        cancelState={{ active: isTurnActive, onCancel: cancel }}
      />
    </div>
  );
}

/**
 * Compact a token count for the boundary marker: `102150` -> `102k`,
 * `2710` -> `2.7k`, `950` -> `950`. Rounded, because the marker's job is to
 * convey magnitude at a glance, not to be arithmetic.
 */
export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  const thousands = tokens / 1000;
  return thousands < 10 ? `${Math.round(thousands * 10) / 10}k` : `${Math.round(thousands)}k`;
}

/**
 * The boundary marker's line.
 *
 * Deliberately a STATEMENT OF FACT, never a promise. "Context compacted
 * (102k -> 2.7k)" reports what happened; anything of the form "your history
 * is preserved" would be a guarantee, and SDK-side compaction fidelity has
 * been measured non-deterministic (see docs/design/embedded-agent-worker.md
 * § Compaction, "Summary fidelity") -- a single counterexample would make
 * such a line a lie. The numbers are the point: a startlingly aggressive
 * compaction reports its own severity to the user.
 *
 * `coverage` branches that statement of fact into three shapes, none of
 * which may fall through to another by accident (mirrors
 * `conversation-seed.ts`'s `compactionSeedLeadIn`, the sibling branch for the
 * restore seed's own totality claim):
 *
 * - `'full'` -- the only state where `preTokens` IS the whole
 *   pre-compaction conversation's size, so showing it as "Nk -> Mk" is true.
 *   Keeps today's exact wording.
 * - `'partial'` -- `preTokens` is a narrowed tail suffix of a longer
 *   conversation, not the whole before-size. States plainly that only the
 *   most recent portion was compacted, so a reader cannot mistake the
 *   suffix's size for the total.
 * - `undefined` -- UNKNOWN, the state every row persisted before this field
 *   existed carries, forever. Never rendered as `'full'`: whatever
 *   `preTokens` this row carries might itself already be a suffix from a
 *   partial compaction the row has no way to declare, so the before-size
 *   number is omitted entirely rather than shown as if it were the total.
 *
 * Falls back to the bare marker when the engine supplied no figures at all,
 * regardless of coverage, rather than printing a fabricated or zeroed one.
 */
export function formatCompactionBoundaryLabel(
  preTokens: number | undefined,
  postTokens: number | undefined,
  coverage: 'full' | 'partial' | undefined,
): string {
  if (preTokens === undefined || postTokens === undefined) return '— Context compacted —';
  const pre = formatTokenCount(preTokens);
  const post = formatTokenCount(postTokens);
  if (coverage === 'partial') {
    return `— Compacted the most recent ${pre} of a longer conversation (→ ${post}) —`;
  }
  if (coverage === 'full') {
    return `— Context compacted (${pre} → ${post}) —`;
  }
  // Neutral, deliberately making no totality claim: `pre` might already be a
  // partial-compaction suffix this legacy row has no way to declare, so the
  // before-size is dropped rather than shown as if it were the whole.
  return `— Context compacted (before-size unknown → ${post}) —`;
}

/**
 * Fenced-code-block languages that get a Preview toggle. Matched
 * case-insensitively against the `language-*` className react-markdown/
 * rehype-sanitize places on a fenced block's `<code>` element (e.g. an LLM
 * writing ` ```SVG ` still gets a preview).
 */
const PREVIEWABLE_LANG_PATTERN = /^language-(html|svg)$/i;

/** Returns the single `<code>` hast child of a `<pre>` node, or null if absent (defensive -- should always be present for a fenced block). */
function findCodeChild(node: HastElement | undefined): HastElement | null {
  if (!node) return null;
  const child = node.children.find(
    (c): c is HastElement => c.type === 'element' && c.tagName === 'code',
  );
  return child ?? null;
}

/** Reads the `code` node's `className` and matches it against PREVIEWABLE_LANG_PATTERN. Returns null for inline spans/unrelated languages -- those must render unchanged. */
function detectPreviewLang(codeNode: HastElement): 'html' | 'svg' | null {
  const rawClassName = codeNode.properties?.className;
  const classNames = Array.isArray(rawClassName) ? rawClassName.map(String) : [];
  for (const className of classNames) {
    const match = PREVIEWABLE_LANG_PATTERN.exec(className);
    if (match) return match[1].toLowerCase() as 'html' | 'svg';
  }
  return null;
}

/** Concatenates the text content of a hast node's descendant text nodes, depth-first. */
function extractText(node: HastElement): string {
  return node.children
    .map((child) => {
      if (child.type === 'text') return (child as HastText).value;
      if (child.type === 'element') return extractText(child as HastElement);
      return '';
    })
    .join('');
}

/**
 * Custom `pre` renderer for the finalized-assistant-message Markdown
 * pipeline. react-markdown passes the underlying hast `Element` via
 * `node` (passNode: true), which is used directly to detect a
 * html/svg-language fenced block and extract its raw text -- rather than
 * also overriding `code` and inspecting its rendered React children/props.
 * This keeps the default `code`/inline-code rendering completely untouched
 * (inline `code` spans never reach this component at all, since only a
 * fenced block's wrapping `<pre>` does), and confines all preview-detection
 * logic to a single override.
 *
 * On a match, renders the normal `<pre>` block exactly as before, plus a
 * `PreviewPanel` as a sibling immediately below it (never nested inside
 * `<pre>`/`<code>`).
 */
function PreviewablePre(props: JSX.IntrinsicElements['pre'] & ExtraProps) {
  const { node, children, ...rest } = props;
  const codeNode = findCodeChild(node);
  const lang = codeNode ? detectPreviewLang(codeNode) : null;

  if (!codeNode || lang === null) {
    return <pre {...rest}>{children}</pre>;
  }

  return (
    <>
      <pre {...rest}>{children}</pre>
      <PreviewPanel code={extractText(codeNode)} lang={lang} />
    </>
  );
}

/** How long the Check-icon/"Copied!" feedback state holds before reverting to the idle Copy icon (#1118). */
const COPY_MARKDOWN_FEEDBACK_MS = 1500;

/**
 * Icon-only button pinned to the bottom-right of an assistant message
 * bubble. Copies the message's raw markdown SOURCE (the `text` prop, as
 * received from the agent) to the clipboard -- never the rendered HTML the
 * Markdown pipeline produces. On click, swaps to a Check icon and a
 * "Copied!" tooltip for COPY_MARKDOWN_FEEDBACK_MS before reverting.
 */
function CopyMarkdownButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const revertTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (revertTimeoutRef.current !== null) clearTimeout(revertTimeoutRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await copyToClipboard(text);
    } catch (err) {
      logger.error('Failed to copy markdown:', err);
      return;
    }

    setCopied(true);
    if (revertTimeoutRef.current !== null) clearTimeout(revertTimeoutRef.current);
    revertTimeoutRef.current = setTimeout(() => setCopied(false), COPY_MARKDOWN_FEEDBACK_MS);
  };

  const label = copied ? 'Copied!' : 'Copy as markdown';

  return (
    <button
      onClick={handleCopy}
      title={label}
      aria-label={label}
      className="text-gray-500 hover:text-gray-200 p-1 rounded hover:bg-slate-700 shrink-0"
    >
      {copied ? <CheckIcon className="w-3.5 h-3.5" /> : <CopyIcon className="w-3.5 h-3.5" />}
    </button>
  );
}

/**
 * Humanized labels for every {@link PtyNotificationKind}.
 * `satisfies Record<PtyNotificationKind, string>` makes a future addition to
 * the shared enum a compile error here until a label is added -- see
 * design-principles.md "Enforce constraints through structure, not
 * convention".
 */
const NOTIFICATION_KIND_LABELS = {
  'inbound-event': 'Inbound Event',
  'internal-message': 'Message',
  'internal-timer': 'Timer',
  'internal-review-comment': 'Review Comment',
  'internal-reviewed': 'Review Completed',
  'internal-process': 'Process',
  'internal-conditional-wakeup': 'Conditional Wakeup',
  'internal-agent-spawn-failed': 'Agent Spawn Failed',
  'internal-worker-interrupted': 'Worker Interrupted',
  'internal-todo-resolved': 'Todo Resolved',
  'internal-todo-comment': 'Todo Comment',
  'internal-paused-digest': 'Paused Digest',
  'internal-restart-prompt': 'Restart Prompt',
} satisfies Record<PtyNotificationKind, string>;

/** Cap (in characters) for the fallback preview derived from a notification's raw text -- see notificationPreviewText. */
const NOTIFICATION_PREVIEW_CAP = 140;

/**
 * Collapsed-row preview text for a notification entry: the `summary` field
 * when the notification's kind carries one (`internal-message`/
 * `inbound-event`), otherwise a capped first line of the raw text --
 * `buildPtyNotificationText` (server) always embeds `timestamp=<ISO8601>` as
 * the first field, so this fallback already surfaces a timestamp without any
 * separate date-parsing logic here.
 */
function notificationPreviewText(entry: { text: string; notification: EmbeddedAgentServerNotification }): string {
  if (entry.notification.summary !== undefined) return entry.notification.summary;
  const firstLine = entry.text.trim().split('\n')[0] ?? '';
  return firstLine.length > NOTIFICATION_PREVIEW_CAP
    ? `${firstLine.slice(0, NOTIFICATION_PREVIEW_CAP)}…`
    : firstLine;
}

type NotificationEntry = Extract<EmbeddedAgentChatEntry, { kind: 'user-message' }> & {
  notification: EmbeddedAgentServerNotification;
};

/**
 * Muted, full-width, collapsed-by-default row for a system-originated
 * internal notification delivered as a `user-message` -- visually distinct
 * from both the user-bubble (`bg-blue-600/80`) and the
 * assistant-message (`bg-slate-800`) treatments. Raw text renders as a plain
 * text node (never through the Markdown pipeline) since it is operational
 * metadata, not agent prose.
 */
function NotificationRow({ entry }: { entry: NotificationEntry }) {
  const label = NOTIFICATION_KIND_LABELS[entry.notification.kind];
  return (
    <div className="text-sm text-gray-500 bg-slate-800/40 border border-slate-700/60 rounded px-3 py-2">
      <details>
        <summary className="cursor-pointer flex items-center gap-2 text-xs text-gray-400">
          <span className="uppercase tracking-wide text-[10px] text-gray-600 shrink-0">{label}</span>
          <span className="truncate">{notificationPreviewText(entry)}</span>
        </summary>
        <div className="mt-2 min-w-0 whitespace-pre-wrap text-xs text-gray-400 font-mono [overflow-wrap:anywhere]">
          {entry.text}
        </div>
      </details>
    </div>
  );
}

/**
 * `attachment.path` is an absolute server-side path; the chip shows only
 * the final path segment, never the full path.
 */
function attachmentFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

interface ChatEntryRowProps {
  entry: OutsideEntry;
  /**
   * The declared window, for the rows that exist to contradict it. Passed in
   * rather than read from the entry because it is a property of the agent
   * definition, not of the moment the row records -- and shipping it on the
   * event would put one number on two routes that can then disagree.
   */
  contextWindowTokens?: number;
}

function ChatEntryRow({ entry, contextWindowTokens }: ChatEntryRowProps) {
  switch (entry.kind) {
    case 'user-message': {
      if (entry.notification) {
        return <NotificationRow entry={entry as NotificationEntry} />;
      }
      const attachments = entry.attachments;
      const hasAttachments = attachments !== undefined && attachments.length > 0;
      // File-only sends (no typed text) are reachable per MessagePanel's
      // canSend logic, so an attachment-only message must not render an
      // empty, invisible bubble alongside its chip row.
      const showBubble = entry.text.length > 0 || !hasAttachments;
      return (
        <div className="flex justify-end">
          <div className="flex flex-col items-end gap-1 min-w-0 max-w-[80%]">
            {hasAttachments && (
              <div className="flex flex-wrap justify-end gap-1">
                {attachments.map((attachment, index) => (
                  <span
                    key={`${attachment.path}-${index}`}
                    className="inline-flex items-center gap-1 bg-slate-700/60 text-gray-300 text-xs rounded px-2 py-0.5"
                  >
                    {attachmentFileName(attachment.path)}
                  </span>
                ))}
              </div>
            )}
            {showBubble && (
              <div className="min-w-0 w-full rounded-lg bg-blue-600/80 text-white px-3 py-2 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {entry.text}
              </div>
            )}
          </div>
        </div>
      );
    }
    case 'assistant-message':
      return (
        <div className="flex justify-start">
          <div className="memo-content min-w-0 rounded-lg bg-slate-800 text-gray-100 px-3 py-2 text-sm">
            <Markdown
              remarkPlugins={[remarkGfm]}
              rehypePlugins={[rehypeSanitize]}
              // Assistant text is agent-authored, so its links get the same
              // discipline as the memo panel. `rehypeSanitize` runs on the
              // hast before React renders, so the `a` override's `target` /
              // `rel` are not stripped by it (pinned by the link tests).
              urlTransform={untrustedUrlTransform}
              // Preview toggle activation is gated on finalized content only:
              // a still-streaming message may contain an unclosed fence, and
              // previewing partial/unsanitized-looking markup mid-stream is
              // out of scope. The link override applies to streaming entries
              // too, since a link can be complete mid-stream.
              components={{ a: UntrustedLink, ...(entry.streaming ? {} : { pre: PreviewablePre }) }}
            >
              {entry.text}
            </Markdown>
            {entry.streaming && <span className="inline-block w-1.5 h-3.5 ml-0.5 bg-gray-400 animate-pulse align-middle" aria-hidden="true" />}
            {!entry.streaming && (
              <div className="flex justify-end mt-1">
                <CopyMarkdownButton text={entry.text} />
              </div>
            )}
          </div>
        </div>
      );
    case 'turn-error':
      return (
        <div className="text-sm text-red-400 bg-red-950/40 border border-red-800/50 rounded px-3 py-2">
          Turn error: {entry.message}
        </div>
      );
    case 'fatal':
      return (
        <div className="text-sm text-red-300 bg-red-950/60 border border-red-700 rounded px-3 py-2 font-medium">
          Fatal: {entry.message}
        </div>
      );
    case 'exited':
      // Idle eviction: the server dropped this subprocess on purpose, and the
      // next message brings it back with no user action -- so this branch is a
      // boundary marker in the same visual register as `context-compacted`,
      // with no Restart button to offer work the user does not have to do.
      //
      // The test is `=== 'evicted'` and nothing else: `reason` is absent on a
      // row written by an older server, and an absent reason must render as
      // the ordinary exit line below, exactly as it always did.
      if (entry.reason === 'evicted') {
        return (
          <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2 text-xs">
            — The agent was paused to free memory; sending a message resumes it —
          </div>
        );
      }
      // R1 (#1455): a pure historical fact, structurally -- no interactive
      // affordance of any kind. The Restart action lives OUTSIDE the
      // transcript, driven by CURRENT state (`currentExit`), never by which
      // row happens to be last; see the sibling element in this file's main
      // render body and the store's `currentExit` doc comment. Rendering an
      // affordance per row is exactly the bug this Issue removes: every
      // historical exit accumulated its own live-looking Restart button,
      // even long after a later restart had superseded it.
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 rounded px-3 py-2">
          Agent process exited{entry.code !== null ? ` (code: ${entry.code})` : ''}.
          {entry.stderrTail !== undefined && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-gray-400">Show process output</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-xs">
                {entry.stderrTail}
              </pre>
            </details>
          )}
        </div>
      );
    case 'window-clamp':
      // Signal 2 has no compaction behind it, so no boundary line carries
      // this: without its own row the only surface is 2px of hatching whose
      // meaning is in a tooltip.
      return (
        <div className="text-xs text-amber-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2">
          This turn reported {entry.promptTokens.toLocaleString('en-US')} tokens of input
          {contextWindowTokens !== undefined
            ? `, against the ${contextWindowTokens.toLocaleString('en-US')} configured for this agent`
            : ''}
          . The reading looks capped at the provider's own limit, so it may be silently dropping
          input that does not fit{' — '}check this agent's context window setting.
        </div>
      );
    case 'context-compacted': {
      // "One line marking the compaction boundary appears in the
      // transcript." A summary, when the engine produced one, hangs off it
      // as a disclosure rather than expanding the line.
      const label = formatCompactionBoundaryLabel(entry.preTokens, entry.postTokens, entry.coverage);
      // When the compaction was forced by a rejection that named the
      // provider's real input limit, that number is the one thing here the
      // operator can act on -- their configured window disagrees with it.
      // Rendered as its own line rather than folded into the label, because
      // the label describes this compaction while this describes the
      // configuration that keeps causing them.
      const statedLimit = entry.providerStatedWindowTokens;
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2">
          {statedLimit !== undefined ? (
            <div className="mb-1 text-xs text-amber-400">
              The provider states its input limit is {statedLimit.toLocaleString('en-US')} tokens.
              If this agent declares a larger context window, compaction fires later than
              intended{' — '}check its context window setting.
            </div>
          ) : null}
          {entry.summary !== undefined ? (
            <details>
              <summary className="cursor-pointer text-xs text-gray-400">{label}</summary>
              <div className="mt-2 min-w-0 whitespace-pre-wrap text-xs text-gray-300 [overflow-wrap:anywhere]">
                {entry.summary}
              </div>
            </details>
          ) : (
            <div className="text-xs text-gray-400">{label}</div>
          )}
        </div>
      );
    }
    case 'context-handoff':
      // LEGACY (#1401): no engine emits this any more, but a transcript
      // written before the compaction swap replays these rows on every
      // history load. Removing this case would render an old transcript with
      // a silent hole where a real boundary was, so it stays -- regression-
      // locked by a historical-stream fixture in the sibling test.
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2">
          <details>
            <summary className="cursor-pointer text-xs text-gray-400">
              — Context handoff: conversation restarted from summary —
            </summary>
            <div className="mt-2 min-w-0 whitespace-pre-wrap text-xs text-gray-300 [overflow-wrap:anywhere]">
              {entry.distillation}
            </div>
          </details>
        </div>
      );
    case 'restore-failure-boundary':
      // Transcript Restore, R2 (#1447 stage 4): a reconstruction boundary,
      // same visual family as `context-compacted` above -- but with no
      // `<details>` disclosure, since the marker carries no summary (memory
      // starts from nothing at this boundary, unlike a compaction). Every
      // byte before this line is retained and still visible above it; only
      // the model's memory restarts here.
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2 text-xs">
          — Earlier conversation could not be restored; this turn continues from here —
        </div>
      );
    case 'turn-interrupted':
      // R1: the process went away before this turn was answered. A distinct
      // row from `turn-error` on purpose -- nothing reported an error, so
      // this is styled as a neutral marker rather than a failure, and its
      // wording says only what the server observed.
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2 text-xs">
          — This turn was interrupted before it finished, and was not answered —
        </div>
      );
    case 'restore-failure-declaration':
      // Transcript Restore, R6 (#1447 stage 4): restore-TRANSPARENT, quiet
      // notification row -- same rendering register as `turn-interrupted`
      // above, not a reconstruction boundary. Declares an asymmetry that
      // survives every subsequent incarnation until the next reset: the
      // display no longer shows the earlier conversation, but the
      // `claude-sdk` engine's own SDK session store may still remember it.
      // The incarnation-scoped #1449 banner above is a separate, live
      // notice; this row is the durable transcript record beneath it.
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2 text-xs">
          — This worker's earlier conversation is not shown here, but the agent may still remember it —
        </div>
      );
    case 'restore-repair':
      return (
        <div className="text-sm text-gray-400 bg-slate-800/60 border border-slate-700 rounded px-3 py-2">
          <details>
            <summary className="cursor-pointer text-xs text-gray-400">
              — Some tool calls were interrupted by a restart and marked as errors —
            </summary>
            <div className="mt-2 min-w-0 text-xs text-gray-300">
              {entry.toolCallIds.length} tool call{entry.toolCallIds.length === 1 ? '' : 's'} affected.
            </div>
          </details>
        </div>
      );
    default: {
      const _exhaustive: never = entry;
      return _exhaustive;
    }
  }
}

type ThinkingEntry = Extract<EmbeddedAgentChatEntry, { kind: 'assistant-thinking' }>;

/**
 * Inline (non-collapsible) block for streamed thinking/reasoning text,
 * rendered directly inside the WorkingAccordion body. Previously this was
 * its own nested <details>/<summary> accordion, requiring a second click
 * after opening Working -- flattened per #1119 (owner: the extra nesting
 * level served no purpose Thinking specifically needed, unlike ToolCallCard
 * below, which keeps its own accordion since individual tool calls are
 * still meaningfully toggled one at a time). Body renders as plain text
 * (NOT through the Markdown pipeline -- out of scope per #1070) with the
 * same overflow-wrap treatment as the Markdown message bubbles (#1071),
 * since thinking narrative can also contain long unbroken tokens (e.g.
 * quoted file contents).
 *
 * Only invoked from inside WorkingAccordion, which already supplies the
 * chat-bubble positioning (flex justify-start / max-w-[80%]); this
 * component renders just its own card so the two don't double-nest. Opening
 * Working now directly reveals this block's content -- there is no
 * intermediate collapsed state of its own.
 */
function ThinkingBlock({ entry }: { entry: ThinkingEntry }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-800/40 px-3 py-2 text-xs">
      <div className="text-gray-500 flex items-center gap-1.5">
        <span>Thinking</span>
        {entry.streaming && (
          <span className="inline-block w-1.5 h-3 bg-gray-500 animate-pulse align-middle" aria-hidden="true" />
        )}
      </div>
      <div className="mt-2 min-w-0 whitespace-pre-wrap text-gray-500 [overflow-wrap:anywhere]">
        {entry.text}
      </div>
    </div>
  );
}

type ToolCallEntry = Extract<EmbeddedAgentChatEntry, { kind: 'tool-call' }>;

function ToolCallCard({ entry }: { entry: ToolCallEntry }) {
  const hasResult = entry.result !== null;
  const isError = hasResult && entry.result?.ok === false;

  return (
    <div
      className={`text-sm rounded border px-3 py-2 ${
        isError ? 'bg-red-950/30 border-red-800/50' : 'bg-slate-800 border-slate-700'
      }`}
    >
      <details>
        <summary className="cursor-pointer text-gray-300 font-mono text-xs flex items-center gap-2">
          <span className="text-purple-400">tool</span>
          {entry.name}
          {!hasResult && <span className="text-gray-500">(running...)</span>}
        </summary>
        <pre className="mt-2 min-w-0 text-xs text-gray-400 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {JSON.stringify(entry.args, null, 2)}
        </pre>
      </details>
      {hasResult && (
        <div className={`mt-2 min-w-0 text-xs font-mono whitespace-pre-wrap [overflow-wrap:anywhere] ${isError ? 'text-red-300' : 'text-gray-400'}`}>
          {entry.result?.result}
        </div>
      )}
    </div>
  );
}

/**
 * Fixed label for the per-run "Working" accordion. A single named constant
 * so the label can be renamed later without touching render logic.
 */
const WORKING_LABEL = 'Working';

function formatWorkingSummary(group: WorkingGroup): string {
  const toolCallCount = group.entries.filter((e) => e.kind === 'tool-call').length;
  if (toolCallCount === 0) return WORKING_LABEL;
  return `${WORKING_LABEL} (${toolCallCount} tool call${toolCallCount === 1 ? '' : 's'})`;
}

/**
 * Collapsed-by-default accordion that groups one consecutive run of
 * thinking/tool-call activity into a single row, keeping the chat surface a
 * clean transcript. A turn that iterates through several tool-use rounds
 * produces one of these per run, interleaved with any narration between
 * rounds -- not one accordion for the whole turn.
 *
 * Keyed at the call site by the run's FIRST entry's stable store-assigned
 * key (not `turnId`, which is no longer unique per run once a turn can
 * produce multiple runs) so React reuses the same DOM node across
 * re-renders as the run streams -- native <details open> state lives on the
 * DOM node, not React state, so a stable key is what keeps a user-expanded
 * accordion open while more entries are appended to the same run. The first
 * entry's key never changes while the run is open (new entries only ever
 * append to the run's tail), so it is stable for the run's whole lifetime.
 */
function WorkingAccordion({ group }: { group: WorkingGroup }) {
  const isStreaming = group.entries.some(
    (e) => (e.kind === 'assistant-thinking' && e.streaming) || (e.kind === 'tool-call' && e.result === null),
  );
  return (
    <div className="flex justify-start">
      <div className="max-w-[80%] rounded-lg border border-slate-800 bg-slate-800/40 px-3 py-2 text-xs">
        <details>
          <summary className="cursor-pointer text-gray-500 flex items-center gap-1.5">
            <span>{formatWorkingSummary(group)}</span>
            {isStreaming && (
              <span className="inline-block w-1.5 h-3 bg-gray-500 animate-pulse align-middle" aria-hidden="true" />
            )}
          </summary>
          <div className="mt-2 space-y-2">
            {group.entries.map((entry) =>
              entry.kind === 'assistant-thinking' ? (
                <ThinkingBlock key={entry.key} entry={entry} />
              ) : (
                <ToolCallCard key={entry.key} entry={entry} />
              ),
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
