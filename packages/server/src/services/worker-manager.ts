/**
 * WorkerManager - Manages worker lifecycle and PTY operations.
 *
 * Responsibilities:
 * - Worker initialization (create worker objects)
 * - PTY activation (spawn PTY processes)
 * - Worker I/O (attach/detach callbacks, write input, resize)
 * - Worker recovery (restore workers after server restart)
 * - Conversion between internal and public worker types
 *
 * Note: This class does NOT know about sessions. SessionManager is responsible
 * for session-level concerns and calls WorkerManager with appropriate context.
 */

import type {
  Worker,
  AgentWorker,
  TerminalWorker,
  GitDiffWorker,
  FileViewerWorker,
  EmbeddedAgentWorker,
  AgentActivityState,
  ExitReason,
  EmbeddedAgentDefinition,
} from '@agent-console/shared';
import {
  buildAgentParameterTemplateVars,
  templateSupportsModel,
  templateSupportsReasoningEffort,
} from '@agent-console/shared';
import type {
  PersistedWorker,
  PersistedAgentWorker,
  PersistedTerminalWorker,
  PersistedGitDiffWorker,
  PersistedFileViewerWorker,
  PersistedEmbeddedAgentWorker,
} from '../repositories/persisted-types.js';
import type {
  InternalWorker,
  InternalPtyWorker,
  InternalAgentWorker,
  InternalTerminalWorker,
  InternalGitDiffWorker,
  InternalFileViewerWorker,
  InternalEmbeddedAgentWorker,
  WorkerCallbacks,
  Disposable,
} from './worker-types.js';
import type { InternalSession, SessionCreationContext } from './internal-types.js';
import { isFreshStartSdkSessionId, resolveStartupIntent, type StartupIntent } from './startup-intent.js';
import { unknownConversationExistence, type AskConversationExistence } from './agents/conversation-existence.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import type { UserMode } from './user-mode.js';
import { assertSpawnCwdExists, SpawnCwdMissingError } from './user-mode.js';
import { SessionDeletingError, SessionPausingError, ServerStoppingError } from '../lib/errors.js';
import type { AgentConsoleContext } from './agent-console-env.js';
import { ActivityDetector } from './activity-detector.js';
import { startupQuestionPatternsFor } from './agents/startup-question-patterns.js';
import { CLAUDE_CODE_AGENT_ID } from './agent-manager.js';
import type { AgentManager } from './agent-manager.js';
import { agentWorkerEnvVars, expandTemplate } from '../lib/template.js';
import { computeDefaultBaseSpec } from './git-diff-service.js';
import { serverConfig } from '../lib/server-config.js';
import type { WorkerOutputFileManager } from '../lib/worker-output-file.js';
import { buildPtyNotificationText } from '../lib/pty-notification.js';
import { extractCommandToken } from '../lib/command-token.js';
import { buildDirectSentinelShellCommand, buildElevatedSentinelCommand, withExitAfterAgent } from './sentinel-spawn-command.js';
import { getUnsetEnvPrefix } from './env-filter.js';
import type { McpTokenRegistry } from '../mcp/mcp-auth.js';
import { CWD_FAILED_EXIT_CODE, isMultiUserAuthMode, writeUserOwnedSecretFile, rmRecursiveAsUser, shouldElevateForUser, type runAsUser } from './privilege-elevation.js';
import { lookupOsUser, type LookupOsUserFn } from './os-user-lookup.js';
import { listDescendantPids, signalPids } from '../lib/process-tree.js';
import { resolveEffectiveContextWindow } from './embedded-agent-context-window.js';
import {
  resolveEffectiveModelParams,
  hasEmbeddedAgentParameterOverride,
} from './embedded-agent-model-params.js';
import { toPublicTerminalAgentModelParams } from './terminal-agent-model-params.js';
import { createLogger } from '../lib/logger.js';
import { getConfigDir } from '../lib/config.js';
import * as path from 'node:path';
import { NOTIFICATION_IDLE_GATE_DEFAULTS } from './pause-disposition.js';

const logger = createLogger('worker-manager');

/** Bounds each delete of a worker's token or prompt file; an activation can be waiting for it. */
const WORKER_FILE_DELETE_TIMEOUT_MS = 30_000;

/** Bounds each write of a worker's token or prompt file, so that an activation cannot hang on it. */
const WORKER_FILE_WRITE_TIMEOUT_MS = 30_000;

/** Name of the env var carrying the MCP token FILE PATH (never the raw token). */
const MCP_TOKEN_FILE_ENV_VAR = 'AGENT_CONSOLE_MCP_TOKEN_FILE';

/** Maximum time to wait for a PTY process to exit after kill signal. */
const PTY_EXIT_TIMEOUT_MS = 5000;
// If an agent worker's login-shell sentinel is never detected,
// the pre-sentinel swallow gate keeps the worker's output log at 0 bytes
// forever with no other signal. This bounds that silence.
const SENTINEL_WATCHDOG_TIMEOUT_MS = 15000;

/** The size an agent terminal starts with, shared by its PTY and its screen model. */
const AGENT_TERMINAL_SIZE = { cols: 120, rows: 30 } as const;

/**
 * Format a Date as ISO-8601 with the LOCAL UTC offset (e.g.
 * `2026-10-09T15:00:00+09:00`), not `Date.prototype.toISOString()`'s
 * always-UTC `Z` suffix. Used only by the restore-boundary marker's
 * human-readable timestamp.
 */
function formatIsoWithLocalOffset(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMinutes = Math.abs(offsetMinutes);
  const offsetH = pad(Math.floor(absMinutes / 60));
  const offsetM = pad(absMinutes % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${offsetH}:${offsetM}`
  );
}

/**
 * Context passed from SessionManager for worker operations.
 * WorkerManager doesn't know about sessions directly.
 */
export interface WorkerContext {
  sessionId: string;
  /**
   * The session object the caller captured before activating. Before each file write and the spawn it is asked,
   * by identity, whether the session was deleted or replaced and whether the worker is still wanted.
   */
  session: InternalSession;
  locationPath: string;
  repositoryEnvVars: Record<string, string>;
  /** OS username for PTY process ownership. Used by MultiUserMode for sudo -u. */
  username: string;
  /** Path resolver for session data directories (messages, memos, outputs). */
  resolver: SessionDataPathResolver;
}

/** What the checks of an activation read. */
type ActivationContext = WorkerContext & { revived: boolean };

/** A prompt or MCP token file of one worker. */
type WorkerSecretFile = NonNullable<InternalAgentWorker['promptFile']>;

/** An activation gave way to a restart or the deletion of its worker and spawned nothing. */
export class ActivationSupersededError extends Error {
  constructor() {
    super('The worker was restarted or deleted');
    this.name = 'ActivationSupersededError';
  }
}

/**
 * Parameters for initializing an agent worker.
 */
export interface AgentWorkerInitParams {
  id: string;
  name: string;
  createdAt: string;
  agentId: string;
  /**
   * Whether this worker is the session's initial agent worker, created with
   * a non-empty `initialPrompt`. Gates whether `restartAgentWorker` re-injects
   * the session's `initialPrompt` on a restart that never actually delivered
   * it. `false`/omitted for workers added later via the generic add-worker
   * route.
   */
  deliverInitialPromptOnActivation?: boolean;
  /** See `InternalAgentWorker.model`. `null`/omitted = no override. */
  model?: string | null;
  /** See `InternalAgentWorker.reasoningEffort`. `null`/omitted = no override. */
  reasoningEffort?: string | null;
  /** See `InternalAgentWorker.sdkSessionId`. `null`/omitted = mint a fresh one on next activation. */
  sdkSessionId?: string | null;
}

/**
 * Parameters for initializing a terminal worker.
 */
export interface TerminalWorkerInitParams {
  id: string;
  name: string;
  createdAt: string;
}

/**
 * Parameters for initializing a file-viewer worker.
 */
export interface FileViewerWorkerInitParams {
  id: string;
  name: string;
  createdAt: string;
}

/**
 * Parameters for initializing an embedded-agent worker.
 */
export interface EmbeddedAgentWorkerInitParams {
  id: string;
  name: string;
  createdAt: string;
  embeddedAgentId: string;
  /**
   * Whether this worker is the session's initial embedded-agent worker,
   * created with a non-empty `initialPrompt`. Gates whether
   * `EmbeddedAgentWorkerService` delivers the session's `initialPrompt` as
   * this worker's first user message once the loop reports `ready`.
   * `false`/omitted for workers added later via the generic add-worker route.
   * See `docs/design/embedded-agent-worker.md` "Initial prompt delivery".
   */
  deliverInitialPromptOnActivation?: boolean;
  /** See `InternalEmbeddedAgentWorker.model`. `null`/omitted = no override. */
  model?: string | null;
  /** See `InternalEmbeddedAgentWorker.reasoningEffort`. `null`/omitted = no override. */
  reasoningEffort?: string | null;
  /** See `InternalEmbeddedAgentWorker.contextWindowTokens`. `null`/omitted = no override. */
  contextWindowTokens?: number | null;
}

/**
 * Parameters for initializing a git-diff worker.
 */
export interface GitDiffWorkerInitParams {
  id: string;
  name: string;
  createdAt: string;
  locationPath: string;
  baseCommit?: string;
  /**
   * OS username to run git as during the initial
   * `computeDefaultBaseSpec` call. In multi-user mode this is the
   * worktree-owning user (resolved from the session's `createdBy`), so git
   * does not refuse with "dubious ownership in repository". Pass `null` in
   * single-user mode or when elevation is not required.
   */
  requestUser: string | null;
}

/**
 * Parameters for activating an agent worker's PTY.
 */
export interface AgentActivationParams extends WorkerContext {
  agentId: string;
  /**
   * The already-resolved startup decision for this activation (see
   * `startup-intent.ts`). Callers resolve this once, before this PTY is
   * spawned; this method reads it directly and never re-derives it from
   * `initialPrompt` / worker or session state.
   */
  startupIntent: StartupIntent;
  initialPrompt?: string;
  /** Repository ID for worktree sessions. Omit for quick sessions. */
  repositoryId?: string;
  /** Session creation context holding delegation and template information */
  context?: SessionCreationContext;
  /**
   * Whether this activation is reviving a worker whose PTY had previously died
   * (server restart, hibernation, pause/resume) while the persisted output
   * file remained on disk. When true, `outputOffset` is seeded from the
   * current file size so subsequent `output` events keep the file-absolute
   * semantic the client's IndexedDB cache expects.
   * Set false for fresh worker creation and for `restartWorker` (which
   * truncates the file to zero before activation).
   */
  revived: boolean;
  /**
   * The session owner's `users.id` UUID (`InternalSession.createdBy`). Used
   * (multi-user mode only) to mint an MCP bearer token identity comparable to
   * session ownership, mirroring `EmbeddedAgentWorkerServiceDeps`'s use of
   * `session.createdBy`. When absent (legacy / ownerless session), token
   * minting is skipped -- see the non-fatal skip in `activateAgentWorkerPty`.
   */
  createdByUserId?: string;
}

/** What an agent activation did. */
export interface AgentActivationResult {
  /** False when the worker already had a terminal: the caller has nothing to announce. */
  spawned: boolean;
  /**
   * The activation started a new conversation where the caller asked for, or the worker stood for, an
   * earlier one. False when nothing was spawned.
   */
  startedNewConversation: boolean;
  /** This activation attached the session's initial prompt. False when nothing was spawned. */
  initialPromptAttached: boolean;
}

/** What an unexpected agent exit looked like, for the listener that decides what it means. */
export interface AgentExit {
  /** The activation that just ended typed the initial prompt. */
  typedInitialPrompt: boolean;
  exitCode: number;
  signal: string | null;
  exitedAt: number;
  /** How long the ended terminal had been up. */
  uptimeMs: number;
  /** When a person's input last reached that terminal; null when none did. */
  lastHumanInputAt: number | null;
}

/**
 * Parameters for activating a terminal worker's PTY.
 */
export interface TerminalActivationParams extends WorkerContext {
  /**
   * Whether this activation is reviving a worker whose PTY had previously died
   * (server restart, hibernation, pause/resume) while the persisted output
   * file remained on disk. See `AgentActivationParams.revived` for details.
   */
  revived: boolean;
}

/**
 * Callback type for global activity state changes.
 */
export type GlobalActivityCallback = (
  sessionId: string,
  workerId: string,
  state: AgentActivityState
) => void;

/**
 * Callback type for PTY exit events.
 * Used to notify SessionManager when a worker's PTY exits so it can update
 * the session's activation state.
 */
export type PtyExitCallback = (
  sessionId: string,
  workerId: string,
  reason: ExitReason,
  /** Set for an unexpected exit of an agent worker while the server is not shutting down. */
  agentExit?: AgentExit
) => void;

/**
 * Callback type for global worker exit events.
 */
export type GlobalWorkerExitCallback = (
  sessionId: string,
  workerId: string,
  exitCode: number,
  reason: ExitReason
) => void;

/**
 * Callback fired when a terminal-agent worker's initial-prompt command is
 * injected into its PTY (the post-sentinel `pty.write` in
 * setupWorkerEventHandlers), gated on `worker.promptFile !== null`. Wired
 * by SessionManager to mark `session.initialPromptDelivered = true` and
 * persist it. "Delivered" here means injected, not received; the server
 * cannot observe actual agent receipt.
 */
export type OnInitialPromptInjectedCallback = (sessionId: string, workerId: string) => void;

/** Who wrote the input: a person, or the server on its own. */
export type InputOrigin = 'human' | 'server';

/** Resolves to null where the activation gave way: to a restart or the deletion of its worker, or to the worker's removal from the session. */
export async function nullIfSuperseded<T>(activation: Promise<T>): Promise<T | null> {
  try {
    return await activation;
  } catch (err) {
    if (err instanceof ActivationSupersededError) return null;
    throw err;
  }
}

/**
 * Session info for notification events.
 * Minimal interface to avoid circular dependency with InternalSession.
 */
export interface SessionInfoForNotification {
  id: string;
  title?: string;
  worktreeId: string | null;
  repositoryId: string | null;
}

export class WorkerManager {
  private userMode: UserMode;
  private agentManager: AgentManager;
  private globalActivityCallback?: GlobalActivityCallback;
  private globalPtyExitCallback?: PtyExitCallback;
  private globalWorkerExitCallback?: GlobalWorkerExitCallback;
  private serverShuttingDown = false;
  /**
   * Work that an unexpected exit started and that has not settled, by worker id: the deletion of the
   * MCP token and prompt files, and what the exit listener adds with `addExitWork`. The paths derive
   * from the id, so the next activation of the same id, also on a new worker object, waits before it
   * writes. No entry ever rejects.
   */
  private readonly exitFileCleanups = new Map<string, Promise<void>>();
  /**
   * The activation in progress of each PTY worker object. A second caller waits for it and then
   * decides for itself, so two never start a process or write the same files. Keyed by object, not
   * id: a restart activates a new object and never waits. No entry ever rejects.
   */
  private readonly ptyActivations = new WeakMap<InternalPtyWorker, Promise<void>>();
  /** The ids of the workers deleted, or being deleted, from each session object. */
  private readonly deletedWorkers = new WeakMap<InternalSession, Set<string>>();
  private onInitialPromptInjectedCallback?: OnInitialPromptInjectedCallback;
  private onPtyAttachedCallback?: (sessionId: string, workerId: string) => void;
  private onPtyDetachedCallback?: (workerId: string) => void;

  private answerQuietMs: number = NOTIFICATION_IDLE_GATE_DEFAULTS.answerQuietMs;

  /** How long after a person answers a prompt their keys are waited for before a notice is typed. */
  setAnswerQuietMs(ms: number): void {
    this.answerQuietMs = ms;
  }

  constructor(
    userMode: UserMode,
    agentManager: AgentManager,
    private workerOutputFileManager: WorkerOutputFileManager,
    private mcpTokenRegistry?: Pick<McpTokenRegistry, 'mint' | 'revokeByWorker' | 'revoke'>,
    /** Test seam for OS user lookup (MCP token file destination). Defaults to the real implementation. */
    private lookupOsUserFn: LookupOsUserFn = lookupOsUser,
    /**
     * Test seam threaded into `writeUserOwnedSecretFile` / `rmRecursiveAsUser`
     * for the MCP token file write/delete calls, mirroring the
     * `runAsUserImpl` DI pattern documented in elevation-helpers.md. Defaults
     * to `undefined` so production leaves both helpers on their own default
     * (`runAsUser`).
     */
    private runAsUserImpl?: typeof runAsUser,
    /** Test seam for the process-tree walk in `killWorker`. Defaults to the real implementation. */
    private listDescendantPidsImpl: typeof listDescendantPids = listDescendantPids,
    /** Test seam for the process-tree signal step in `killWorker`. Defaults to the real implementation. */
    private signalPidsImpl: typeof signalPids = signalPids,
    /** Definition lookup for embedded-agent wire conversions (#1556). Defaults to "no definition found" so existing test call sites need no change. */
    private getEmbeddedAgentFn: (id: string) => EmbeddedAgentDefinition | undefined = () => undefined,
    /** Test seam for the pre-spawn cwd existence check. Defaults to the real implementation. */
    private assertSpawnCwdFn: typeof assertSpawnCwdExists = assertSpawnCwdExists,
    /**
     * The error to refuse a spawn with when the server is stopping, or the captured session was deleted, is
     * pausing or was replaced while activation was parked on its awaits (null when the spawn may proceed).
     * Read synchronously right before `spawnPty`.
     */
    private getSpawnRefusal?: (sessionId: string, session: InternalSession) => Error | null,
    /** Whether a conversation exists on the agent's side. Defaults to "unknown", which changes nothing. */
    private askConversationExistence: AskConversationExistence = unknownConversationExistence,
    /** Whether a restart of the worker is in flight. Its new object joins the session only after its own activation. */
    private isRestartInFlight: (sessionId: string, workerId: string) => boolean = () => false,
  ) {
    this.userMode = userMode;
    this.agentManager = agentManager;
  }

  /** A deletion of the worker has begun: no activation of its id may write or spawn from here. */
  markWorkerDeleted(session: InternalSession, workerId: string): void {
    const ids = this.deletedWorkers.get(session) ?? new Set<string>();
    this.deletedWorkers.set(session, ids.add(workerId));
  }

  /** The deletion failed: the worker is still there. */
  unmarkWorkerDeleted(session: InternalSession, workerId: string): void {
    this.deletedWorkers.get(session)?.delete(workerId);
  }

  isWorkerDeleted(session: InternalSession, workerId: string): boolean {
    return this.deletedWorkers.get(session)?.has(workerId) ?? false;
  }

  /**
   * Whether the deletion of the worker has finished. Only then may a refused start remove the worker's
   * output: a running deletion may still fail and keep the worker, and its own cleanup removes the output.
   */
  isWorkerDeletionFinished(session: InternalSession, workerId: string): boolean {
    return this.isWorkerDeleted(session, workerId) && !session.workers.has(workerId);
  }

  /**
   * Whether the worker was deleted, or, for an attach or a resume, another worker object has taken
   * the id over. A new worker object (`revived: false`) may not have joined the session yet.
   */
  private isActivationOvertaken(worker: InternalPtyWorker, params: ActivationContext): boolean {
    if (this.isWorkerDeleted(params.session, worker.id)) return true;
    if (!params.revived) return false;
    return this.isRestartInFlight(params.sessionId, worker.id) || params.session.workers.get(worker.id) !== worker;
  }

  /**
   * Throws where the activation must not write or spawn. Every file write and spawn of an
   * activation calls this with nothing awaited in between.
   */
  private assertActivationMayProceed(worker: InternalPtyWorker, params: ActivationContext): void {
    const spawnRefusal = this.getSpawnRefusal?.(params.sessionId, params.session);
    if (spawnRefusal) throw spawnRefusal;
    if (this.isActivationOvertaken(worker, params)) throw new ActivationSupersededError();
  }

  /** The unsettled work of an unexpected exit of this worker id, if any. */
  pendingExitWork(workerId: string): Promise<void> | undefined {
    return this.exitFileCleanups.get(workerId);
  }

  /** Make the next activation of this worker id wait for `work` too. `work` must not reject. */
  addExitWork(workerId: string, work: Promise<void>): void {
    const combined: Promise<void> = Promise.allSettled([this.exitFileCleanups.get(workerId), work]).then(() => {
      if (this.exitFileCleanups.get(workerId) === combined) this.exitFileCleanups.delete(workerId);
    });
    this.exitFileCleanups.set(workerId, combined);
  }

  /**
   * Set a global callback for all activity state changes (for dashboard broadcast).
   */
  setGlobalActivityCallback(callback: GlobalActivityCallback): void {
    this.globalActivityCallback = callback;
  }

  /**
   * Set a global callback for PTY exit events.
   * Used by SessionManager to update session activation state when workers exit.
   */
  setGlobalPtyExitCallback(callback: PtyExitCallback): void {
    this.globalPtyExitCallback = callback;
  }

  /** A PTY that ends from here on is part of the server's own shutdown, not an unexpected agent exit. */
  markServerShuttingDown(): void {
    this.serverShuttingDown = true;
  }

  /**
   * Set a global callback for all worker exit events (for notifications).
   */
  setGlobalWorkerExitCallback(callback: GlobalWorkerExitCallback): void {
    this.globalWorkerExitCallback = callback;
  }

  /** Called after an agent or terminal worker got a terminal (first activation, restore, restart). */
  setOnPtyAttached(callback: (sessionId: string, workerId: string) => void): void {
    this.onPtyAttachedCallback = callback;
  }

  /** Called when an agent or terminal worker's terminal ended (unexpected exit or managed kill). */
  setOnPtyDetached(callback: (workerId: string) => void): void {
    this.onPtyDetachedCallback = callback;
  }

  private notifyPtyAttached(sessionId: string, workerId: string): void {
    try {
      this.onPtyAttachedCallback?.(sessionId, workerId);
    } catch (err) {
      logger.warn({ sessionId, workerId, err }, 'The PTY attach callback threw');
    }
  }

  /**
   * Set the callback fired when a terminal-agent worker's initial-prompt
   * command is injected into its PTY. See `OnInitialPromptInjectedCallback`.
   */
  setOnInitialPromptInjected(callback: OnInitialPromptInjectedCallback): void {
    this.onInitialPromptInjectedCallback = callback;
  }

  // ========== Worker Initialization ==========

  /**
   * Initialize an agent worker WITHOUT starting the PTY.
   * The PTY will be activated later via activateAgentWorkerPty.
   */
  initializeAgentWorker(params: AgentWorkerInitParams): InternalAgentWorker {
    const { id, name, createdAt, agentId } = params;
    const deliverInitialPromptOnActivation = params.deliverInitialPromptOnActivation ?? false;

    const resolvedAgentId = agentId ?? CLAUDE_CODE_AGENT_ID;
    const agentManager = this.agentManager;
    const agent = agentManager.getAgent(resolvedAgentId) ?? agentManager.getDefaultAgent();

    const worker: InternalAgentWorker = {
      id,
      type: 'agent',
      name,
      createdAt,
      agentId: agent.id,
      pty: null,
      outputBuffer: '',
      outputOffset: 0,
      epoch: Date.now(),
      activityState: 'unknown',
      activityDetector: null,
      postInjectionOutputBytes: 0,
      typedInitialPrompt: false,
      initialPromptAttached: false,
      activatedAt: null,
      commandInjected: false,
      commandInjectedAt: null,
      lastOutputAt: null,
      lastHumanInputAt: null,
      answerQuietUntil: null,
      postInjectionOutputWaiters: new Set(),
      connectionCallbacks: new Map(),
      mcpToken: null,
      promptFile: null,
      deliverInitialPromptOnActivation,
      model: params.model ?? null,
      reasoningEffort: params.reasoningEffort ?? null,
      sdkSessionId: params.sdkSessionId ?? null,
    };

    return worker;
  }

  /**
   * Initialize a terminal worker WITHOUT starting the PTY.
   * The PTY will be activated later via activateTerminalWorkerPty.
   */
  initializeTerminalWorker(params: TerminalWorkerInitParams): InternalTerminalWorker {
    const { id, name, createdAt } = params;

    const worker: InternalTerminalWorker = {
      id,
      type: 'terminal',
      name,
      createdAt,
      pty: null,
      outputBuffer: '',
      outputOffset: 0,
      epoch: Date.now(),
      connectionCallbacks: new Map(),
    };

    return worker;
  }

  /**
   * Initialize a file-viewer worker. It owns no process, buffer or callback:
   * the two read routes are stateless, so there is nothing to activate.
   */
  initializeFileViewerWorker(params: FileViewerWorkerInitParams): InternalFileViewerWorker {
    const { id, name, createdAt } = params;
    return { id, type: 'file-viewer', name, createdAt };
  }

  /**
   * Initialize an embedded-agent worker WITHOUT spawning the subprocess.
   * The subprocess is activated later (Phase 2); a Phase-1 worker persists as
   * deactivated (subprocess/stdin null).
   */
  initializeEmbeddedAgentWorker(params: EmbeddedAgentWorkerInitParams): InternalEmbeddedAgentWorker {
    const { id, name, createdAt, embeddedAgentId } = params;

    const worker: InternalEmbeddedAgentWorker = {
      id,
      type: 'embedded-agent',
      name,
      createdAt,
      embeddedAgentId,
      subprocess: null,
      stdin: null,
      activityState: 'unknown',
      outputOffset: 0,
      epoch: Date.now(),
      connectionCallbacks: new Map(),
      deliverInitialPromptOnActivation: params.deliverInitialPromptOnActivation ?? false,
      sdkSessionId: null,
      // Default ON -- a new worker starts with context management enabled.
      autoCompaction: true,
      model: params.model ?? null,
      reasoningEffort: params.reasoningEffort ?? null,
      contextWindowTokens: params.contextWindowTokens ?? null,
    };

    return worker;
  }

  /**
   * Initialize a git-diff worker (async for base spec computation).
   *
   * The worker stores a base *spec* (intent), not a frozen commit hash. The
   * spec is re-resolved to a concrete hash on every diff computation, so the
   * diff base tracks the moving fork point as the branch absorbs upstream
   * commits.
   */
  async initializeGitDiffWorker(params: GitDiffWorkerInitParams): Promise<InternalGitDiffWorker> {
    const { id, name, createdAt, locationPath, baseCommit, requestUser } = params;

    // An explicitly-provided baseCommit is treated as a verbatim spec (caller
    // intent — e.g. a branch name or commit hash), not pre-resolved. Otherwise
    // compute the default base spec for this repository.
    const baseSpec = baseCommit ?? (await computeDefaultBaseSpec(locationPath, requestUser));

    const worker: InternalGitDiffWorker = {
      id,
      type: 'git-diff',
      name,
      createdAt,
      baseCommit: baseSpec,
    };

    return worker;
  }

  // ========== PTY Activation ==========

  /**
   * Activate PTY for an agent worker.
   * Mutates the worker object to add pty and activityDetector.
   */
  async activateAgentWorkerPty(
    worker: InternalAgentWorker,
    params: AgentActivationParams
  ): Promise<AgentActivationResult> {
    worker.claudeConfigDir = undefined;
    return this.runPtyActivationInTurn(worker, params, () => this.runAgentActivation(worker, params));
  }

  /** Run `run` once no other activation of the worker object is in progress. */
  private async runPtyActivationInTurn<T>(
    worker: InternalPtyWorker,
    params: ActivationContext,
    run: () => Promise<T>
  ): Promise<T> {
    let running = this.ptyActivations.get(worker);
    if (running) {
      do {
        await running;
      } while ((running = this.ptyActivations.get(worker)));
      // What changed during the wait ends it before anything is written: the file paths derive from
      // the id, so they may now belong to another worker object.
      try {
        this.assertActivationMayProceed(worker, params);
      } catch (err) {
        return this.rethrowWithoutDeletedOutput(worker, params, err);
      }
    }
    // Nothing may be awaited between the empty lookup above and this entry.
    const activation = run().catch((err: unknown) => this.rethrowWithoutDeletedOutput(worker, params, err));
    const settled = Promise.allSettled([activation]).then(() => {
      this.ptyActivations.delete(worker);
    });
    this.ptyActivations.set(worker, settled);
    return activation;
  }

  /**
   * Rethrow the error of an activation, first deleting the output of a worker whose deletion has
   * finished: loading it may have written the manifest again after the deletion's own cleanup.
   */
  private async rethrowWithoutDeletedOutput(
    worker: InternalPtyWorker,
    params: ActivationContext,
    error: unknown,
  ): Promise<never> {
    if (this.isWorkerDeletionFinished(params.session, worker.id)) {
      try {
        await this.workerOutputFileManager.deleteWorkerOutput(params.sessionId, worker.id, params.resolver);
      } catch (err) {
        logger.warn(
          { sessionId: params.sessionId, workerId: worker.id, err },
          'Failed to delete the output of a deleted worker',
        );
      }
    }
    throw error;
  }

  /** @internal Exported for testing. Whether an activation of the worker object is in progress. */
  hasPtyActivationInProgress(worker: InternalPtyWorker): boolean {
    return this.ptyActivations.has(worker);
  }

  /** The body of {@link activateAgentWorkerPty}. Only that method calls it. */
  private async runAgentActivation(
    worker: InternalAgentWorker,
    params: AgentActivationParams
  ): Promise<AgentActivationResult> {
    // Before the check below, so that no await separates it from what follows.
    const exitCleanup = this.exitFileCleanups.get(worker.id);
    if (exitCleanup) await exitCleanup;

    // Also before the check: the question takes long.
    const conversationAbsent = await this.isConversationToContinueAbsent(worker, params);

    // Idempotent: If PTY already active, skip
    if (worker.pty !== null) {
      logger.debug(
        { workerId: worker.id, existingPid: worker.pty.pid },
        'Agent worker PTY already active, skipping activation'
      );
      return { spawned: false, startedNewConversation: false, initialPromptAttached: false };
    }

    const { sessionId, locationPath, agentId, repositoryEnvVars, repositoryId, context } = params;
    let startupIntent = params.startupIntent;
    let initialPrompt = params.initialPrompt;
    const freshStartMarked = isFreshStartSdkSessionId(worker.sdkSessionId);

    // Nothing to continue: start the agent under the same id. Whether the initial
    // prompt goes with it is a separate question, answered by the session's own
    // prompt state alone.
    if (conversationAbsent) {
      startupIntent = resolveStartupIntent('fresh', {
        deliverInitialPromptOnActivation: worker.deliverInitialPromptOnActivation,
        initialPrompt: params.session.initialPrompt,
        initialPromptDelivered: params.session.initialPromptDelivered,
      });
      initialPrompt = startupIntent === 'deliver-initial-prompt' ? params.session.initialPrompt : undefined;
    }

    // Fresh-start sentinel (converted session): the worker must start a NEW
    // conversation, whatever the caller resolved. Resume-style callers resolve
    // 'continue' and pass no prompt, so re-resolve the intent as a fresh start
    // from the session's own prompt state. Only `resolveStartupIntent` decides
    // whether anything is delivered; this branch merely corrects the intent
    // and the prompt it was handed. `undefined`/`null` means "not handed"; an
    // empty string is a specified value and is kept. The mint step below
    // renders a new id instead of the sentinel (the effective intent is never
    // 'continue' here), so it never reaches a rendered command.
    if (freshStartMarked) {
      const promptNotHanded = params.initialPrompt === undefined || params.initialPrompt === null;
      startupIntent = resolveStartupIntent('fresh', {
        deliverInitialPromptOnActivation: worker.deliverInitialPromptOnActivation,
        initialPrompt: promptNotHanded ? params.session.initialPrompt : params.initialPrompt,
        initialPromptDelivered: params.session.initialPromptDelivered,
      });
      if (promptNotHanded) {
        initialPrompt = startupIntent === 'deliver-initial-prompt' ? params.session.initialPrompt : undefined;
      }
    }

    // Align outputOffset with file-absolute semantic on revived
    // activation. Must run BEFORE PTY spawn so the very first onData chunk
    // advances from the seeded value, not from 0.
    if (params.revived) {
      worker.outputOffset = await this.workerOutputFileManager.getCurrentOffset(
        sessionId,
        worker.id,
        params.resolver,
      );
      // On revival the stream continues under the persisted generation, so load
      // the epoch from the manifest (overriding the placeholder minted at
      // restore time). Fresh / restarted workers already carry the correct
      // epoch on the worker object and write it into the manifest, so this load
      // is skipped for them — keeping the create path free of extra I/O before
      // the worker is registered (§3.4).
      worker.epoch = await this.workerOutputFileManager.getEpoch(
        sessionId,
        worker.id,
        params.resolver,
        worker.epoch,
      );
    }

    const agentManager = this.agentManager;
    const requestedAgent = agentManager.getAgent(agentId);
    const agent = requestedAgent ?? agentManager.getDefaultAgent();
    if (!requestedAgent) {
      logger.debug(
        { workerId: worker.id, requestedAgentId: agentId, fallbackAgentId: agent.id },
        'Requested agent not found, falling back to default agent'
      );
    }

    const template = startupIntent === 'continue' && agent.continueTemplate
      ? agent.continueTemplate
      : agent.commandTemplate;

    // NOTE: template selection above and the prompt-injection gate below are
    // independent conditions, but the second is unreachable under
    // `startupIntent === 'continue'`: a `continueTemplate` cannot contain
    // `{{prompt}}` -- `packages/shared/src/schemas/agent.ts`
    // (`continueTemplateValidation`) rejects it on create and update, and the
    // builtin's continue template has none. The only unvalidated route is a
    // hand-edited `agents.continue_template` row, which is operator
    // tampering, not a product path.

    // Everything below can leave a partially-activated worker behind: the
    // prompt-file write and the MCP-token mint/write both attach state to
    // `worker` (promptFile / mcpToken) before `worker.pty` is assigned, and
    // `spawnPty` itself can throw synchronously (PTY allocation failure).
    // Neither `pty.onExit` nor `killWorker` ever runs for a worker whose
    // `pty` was never assigned -- and callers (createWorker/restartWorker)
    // discard the worker object entirely on a rejected activation, so
    // nothing else can reach it either. This try/catch is the ONLY closure
    // point for both artifacts; on any failure in this span, clean up
    // whatever was already written before rethrowing the original error
    // unchanged (activation must still fail loudly).
    //
    // `capturedCommand` is set from inside the `try` as soon as `command` is
    // known (after `expandTemplate`), specifically so the catch block below
    // has it available for the cwd-missing diagnostic: that diagnostic
    // fires BEFORE `worker.pendingCommand` is ever assigned (see the
    // assignment a few lines below the `spawnPty` call), so reading
    // `worker.pendingCommand` there would always be undefined.
    let capturedCommand: string | undefined;
    let mintedToken: string | undefined;
    let tokenFileWritten = false;
    // What this activation wrote: the worker's own fields may have changed by the time it gives way.
    let ownPromptFile: WorkerSecretFile | undefined;
    let ownTokenFile: WorkerSecretFile | undefined;
    try {
      // Persist initialPrompt to a file and inject a short `"$(cat '<path>')"`
      // substitution instead of embedding the raw prompt on the sentinel-
      // injected command line: the injected line is typed as PTY
      // typeahead while the tty is still in canonical mode, and canonical-mode
      // input buffers are bounded (~1KB macOS / 4096B Linux) -- a long prompt
      // silently truncates and the agent never starts. Deliberately NOT gated
      // on AUTH_MODE: the underlying truncation reproduces in single-user mode.
      let promptFilePath: string | undefined;
      if (initialPrompt?.trim() && template.includes('{{prompt}}')) {
        const elevate = shouldElevateForUser(params.username);
        let promptsDir: string;
        if (elevate) {
          const osUser = await this.lookupOsUserFn(params.username);
          if (!osUser) {
            logger.error(
              { workerId: worker.id, username: params.username },
              'Could not resolve OS user home directory for prompt file; aborting agent worker PTY activation',
            );
            throw new Error(`Failed to resolve OS user home directory for prompt file (worker ${worker.id})`);
          }
          promptsDir = path.join(osUser.homeDir, '.agent-console', 'prompts');
        } else {
          promptsDir = path.join(getConfigDir(), 'prompts');
        }
        const filePath = path.join(promptsDir, `${worker.id}.prompt`);
        // Set BEFORE the write (not after a successful write): if the write
        // is interrupted partway through (e.g. `cat >` receives a partial
        // stream), the catch block's cleanup below still reaches this path
        // -- `rmRecursiveAsUser`'s `rm -f` is idempotent on a missing or
        // partial file either way.
        this.assertActivationMayProceed(worker, params);
        ownPromptFile = { filePath, username: params.username };
        worker.promptFile = ownPromptFile;
        const writeResult = await writeUserOwnedSecretFile({
          username: params.username,
          filePath,
          content: initialPrompt,
          timeoutMs: WORKER_FILE_WRITE_TIMEOUT_MS,
          runAsUserImpl: this.runAsUserImpl,
        });
        if (writeResult.exitCode !== 0 || writeResult.timedOut) {
          logger.error(
            {
              workerId: worker.id,
              exitCode: writeResult.exitCode,
              timedOut: writeResult.timedOut,
              stderr: writeResult.stderr,
            },
            'Failed to write prompt file; aborting agent worker PTY activation',
          );
          throw new Error(`Failed to write prompt file for worker ${worker.id}`);
        }
        promptFilePath = filePath;
      }

      // Mint a FRESH console-owned conversation id for every non-'continue'
      // activation (fresh creation, a "fresh start" restart, an agent-changed
      // restart, or delivering an owed initial prompt). From `claude`'s point
      // of view each of these IS a brand-new conversation, so it must get an
      // id that has never been used before -- even when `worker.sdkSessionId`
      // is already non-null, because `restartAgentWorker` carries the prior
      // id forward into the new worker object as a default BEFORE this check
      // runs (same-agent restarts), and that stale id must never be reused:
      // `claude --session-id <id>` is for assigning an id to a brand-new
      // conversation, and an already-used id is rejected by the CLI. Only a
      // 'continue'-resolving activation (an explicit continue restart, or a
      // 'system'-preference restart/boot-resume with no prompt owed) keeps
      // whatever id the worker already has -- or stays null for a legacy
      // worker that has never had a fresh activation since this field
      // existed. The id stays in this local until the spawn has succeeded, so a
      // refused or failed activation leaves the worker's id as it was. The
      // caller's persistSession() call after this method returns is what
      // durably writes the mint -- there is no separate persist call inside
      // this method.
      // An absent conversation keeps its id: the agent never began it.
      const mintsConversationId = startupIntent !== 'continue' && !conversationAbsent;
      const sdkSessionId = mintsConversationId ? crypto.randomUUID() : worker.sdkSessionId;
      if (isFreshStartSdkSessionId(sdkSessionId)) {
        throw new Error(`Refusing to render the fresh-start sentinel as a conversation id (worker ${worker.id})`);
      }

      // Merge the worker's own persisted model/reasoning-effort override
      // (agent-surface.md Ruling 3) on top of the generic templateVars mechanism.
      // This ONE merge point is what makes worker-level persistence apply
      // uniformly across fresh creation, restart, and server-restart
      // revival -- all three paths call activateAgentWorkerPty with
      // worker.model/worker.reasoningEffort already populated from their
      // respective sources.
      //
      // Gated on the ACTUALLY-SELECTED `template` (not agent.commandTemplate):
      // a 'continue' startupIntent may select agent.continueTemplate, and a
      // custom agent's continueTemplate may omit the model/effort
      // placeholder(s) commandTemplate has (the builtin Claude Code agent's
      // continueTemplate DOES now also substitute the model override, so
      // its override reaches the continue path too -- see claude-code.ts).
      // Substituting an override into a template that doesn't reference
      // the variable is a silent no-op either way, but
      // gating here keeps the merge honest about what actually reaches the
      // spawned command -- this is an internal template-selection detail, not
      // a user-supplied incapable-agent case, so it must NOT throw (that
      // validation already happened once, at creation time, against
      // commandTemplate -- see WorkerLifecycleManager.createWorker).
      const effectiveTemplateVars = {
        ...context?.templateVars,
        ...buildAgentParameterTemplateVars({
          model: templateSupportsModel(template) ? worker.model : null,
          reasoningEffort: templateSupportsReasoningEffort(template) ? worker.reasoningEffort : null,
        }),
        // `conversationId` carries this worker's console-minted
        // id (see the mint step above) into `claude --session-id <id>` /
        // `claude --resume <id>` via the {{conversationId:+--session-id}} /
        // {{conversationId:+--resume}} optional-argument form. A worker that
        // has never had a fresh activation (legacy, pre-existing field) still has no
        // id -- `continueFallback` supplies the old bare `-c` continuation
        // for that case only, via the plain (always-shell-escaped)
        // {{continueFallback}} form, so it renders as `claude '-c'`
        // (quoted) rather than an unescaped `claude -c`. The two are
        // mutually exclusive by construction: continueFallback only ever
        // has a value when sdkSessionId is null, which is also exactly when
        // conversationId is omitted.
        ...(sdkSessionId !== null ? { conversationId: sdkSessionId } : {}),
        ...(startupIntent === 'continue' && sdkSessionId === null ? { continueFallback: '-c' } : {}),
      };

      const { command, env: templateEnv } = expandTemplate({
        template,
        cwd: locationPath,
        templateVars: effectiveTemplateVars,
        // No inline `prompt`: the command is typed into the PTY, and a prompt
        // reaches it only through the prompt file.
        promptFilePath,
      });
      capturedCommand = command;

      // Build AgentConsole context so the agent knows its own identity.
      // These enable self-delegation (e.g., MCP tools) and agent self-awareness.
      const agentConsoleContext: AgentConsoleContext = {
        baseUrl: `http://localhost:${serverConfig.PORT}`,
        sessionId,
        workerId: worker.id,
        repositoryId,
        parentSessionId: context?.parentSessionId,
        parentWorkerId: context?.parentWorkerId,
      };

      // additionalEnvVars: repository + template env vars
      // Base env (getCleanChildProcessEnv) and AGENT_CONSOLE_* conversion
      // are handled internally by UserMode.spawnPty()
      const additionalEnvVars = agentWorkerEnvVars(repositoryEnvVars, templateEnv);

      // Multi-user mode: mint an MCP bearer token for this worker, write it to
      // a user-owned 0600 file, and inject only the FILE PATH via env. The raw
      // token must NEVER travel through argv or an env var embedded into the
      // elevation's inner shell command string (visible via
      // /proc/<pid>/cmdline of the inner `sh -c` process, see
      // privilege-elevation.ts:buildInnerCommand) -- a file path is not a
      // secret and is safe to pass this way.
      // (docs/design/embedded-agent-worker.md § "MCP caller identity")
      if (isMultiUserAuthMode()) {
        if (!params.createdByUserId) {
          // Non-fatal skip (unlike EmbeddedAgentWorkerService's hard-fail):
          // terminal-agent PTY activation is a long-established
          // availability-critical path (create / revive / restart / restore).
          // The default AGENT_CONSOLE_MCP_AUTH mode is `warn`, so this
          // worker's tokenless MCP calls are merely logged, not rejected;
          // only an operator-opted-in `enforce` would reject them
          // (fail-closed). The worker itself still starts either way.
          logger.warn(
            { workerId: worker.id, sessionId, username: params.username },
            `Agent worker activated without session.createdBy; worker will spawn as server-process user '${params.username}' -- command resolution and file access use that identity, so per-user CLI installs will not resolve (skipping MCP token mint; MCP calls from this worker will be rejected if AGENT_CONSOLE_MCP_AUTH=enforce is set; enforce is opt-in; see AGENT_CONSOLE_MCP_AUTH in the multi-user setup guide)`,
          );
        } else if (this.mcpTokenRegistry) {
          // lookupOsUserFn is an injectable seam (LookupOsUserFn); the built-in
          // implementation never rejects, but an injected implementation (test
          // stub, future variant) is not contractually guaranteed not to throw
          // -- see os-user-lookup.ts's LookupOsUserFn JSDoc. Fold a throw into
          // the same "skip mint, don't fail activation" path as a null result,
          // distinguished by `logger.error` (implementation misbehaved) vs the
          // `logger.warn` below (genuinely unresolved).
          const osUser = await this.lookupOsUserFn(params.username).catch((err: unknown) => {
            logger.error(
              { workerId: worker.id, username: params.username, err },
              'lookupOsUserFn threw unexpectedly during MCP token mint; skipping mint',
            );
            return null;
          });
          if (!osUser) {
            logger.warn(
              { workerId: worker.id, username: params.username },
              'Could not resolve OS user home directory for MCP token file; skipping MCP token mint',
            );
          } else {
            this.assertActivationMayProceed(worker, params);
            const token = this.mcpTokenRegistry.mint({
              sessionId,
              workerId: worker.id,
              userId: params.createdByUserId,
            });
            mintedToken = token;
            const tokenFilePath = path.join(
              osUser.homeDir,
              '.agent-console',
              'mcp-tokens',
              `${worker.id}.token`,
            );
            // Set BEFORE the write (not after a successful write):
            // writeUserOwnedSecretFile's command truncates the destination
            // (`cat >`) before streaming the new content, so a write that
            // fails partway through (the elevated process gets killed
            // mid-stream, or the shell fails after truncation but before the
            // full payload lands) can leave a truncated/partial file behind
            // -- and that file may contain a FRAGMENT OF THE SECRET TOKEN.
            // The outer catch block's cleanup must reach this path even when
            // the failure happens mid-write, not only on a clean exitCode
            // !== 0 result.
            ownTokenFile = { filePath: tokenFilePath, username: params.username };
            worker.mcpToken = ownTokenFile;
            const writeResult = await writeUserOwnedSecretFile({
              username: params.username,
              filePath: tokenFilePath,
              content: token,
              timeoutMs: WORKER_FILE_WRITE_TIMEOUT_MS,
              runAsUserImpl: this.runAsUserImpl,
            });
            if (writeResult.exitCode !== 0 || writeResult.timedOut) {
              const failure = new Error(`Failed to write MCP token file for worker ${worker.id}`);
              // The worker was deleted or taken over: the catch below handles it.
              if (this.isActivationOvertaken(worker, params)) {
                const { exitCode, timedOut, stderr } = writeResult;
                throw Object.assign(failure, { exitCode, timedOut, stderr });
              }
              // Unlike the missing-createdBy case above (a deliberate skip),
              // a write FAILURE after a successful mint is an unexpected error
              // state -- fail loud, mirroring EmbeddedAgentWorkerService's "no
              // orphaned token from a failed activation" invariant. The
              // in-memory revoke here is a fast-path for THIS failure only;
              // the outer catch below also unconditionally calls
              // revokeAndDeleteMcpToken, which now (worker.mcpToken having
              // just been assigned above) also issues the file-level `rm`
              // for the possibly-truncated token file -- this fast-path call
              // only revokes the registry entry a moment sooner than the
              // catch would.
              this.mcpTokenRegistry.revokeByWorker(worker.id);
              logger.error(
                {
                  workerId: worker.id,
                  exitCode: writeResult.exitCode,
                  timedOut: writeResult.timedOut,
                  stderr: writeResult.stderr,
                },
                'Failed to write MCP token file; aborting agent worker PTY activation',
              );
              throw failure;
            }
            tokenFileWritten = true;
            additionalEnvVars[MCP_TOKEN_FILE_ENV_VAR] = tokenFilePath;
          }
        }
      }

      const sentinel = `__AGENT_CONSOLE_READY_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

      await this.assertSpawnCwdFn(locationPath, params.username);

      // Activation can be parked on the awaits above while a deletion, pause or restart starts and
      // finishes: ask again (no await before the spawn) so no PTY outlives its worker. Thrown inside
      // the try, so the catch below takes back the token and the files.
      this.assertActivationMayProceed(worker, params);

      const ptyProcess = this.userMode.spawnPty({
        type: 'agent',
        username: params.username,
        cwd: locationPath,
        additionalEnvVars,
        ...AGENT_TERMINAL_SIZE,
        command,
        agentConsoleContext,
        sentinel,
        // Forward the optional SSH_AUTH_SOCK fallback from the session
        // creation context. Populated only by the MCP delegate path;
        // undefined for every other path so existing behavior is preserved.
        sshAuthSockFallback: context?.sshAuthSockFallback,
      });

      const activityDetector = new ActivityDetector({
        onStateChange: (state) => {
          worker.activityState = state;
          const callbacksSnapshot = Array.from(worker.connectionCallbacks.values());
          for (const callbacks of callbacksSnapshot) {
            callbacks.onActivityChange?.(state);
          }
          this.globalActivityCallback?.(sessionId, worker.id, state);
        },
        activityPatterns: agent.activityPatterns,
        startupQuestionPatterns: startupQuestionPatternsFor(agent),
        terminalSize: AGENT_TERMINAL_SIZE,
      });

      worker.pty = ptyProcess;
      worker.sdkSessionId = sdkSessionId;
      // A new conversation that did not get the prompt ends the obligation to deliver it.
      if (mintsConversationId && promptFilePath === undefined) worker.deliverInitialPromptOnActivation = false;
      worker.typedInitialPrompt = false;
      worker.initialPromptAttached = promptFilePath !== undefined;
      worker.activatedAt = Date.now();
      worker.activityDetector = activityDetector;
      worker.agentId = agent.id;
      worker.loginShellSentinel = sentinel;
      const typedLine = withExitAfterAgent(command);
      if (typedLine === command) {
        logger.info(
          { workerId: worker.id, sessionId },
          'Agent command is not a plain single line; the terminal stays open after the agent ends',
        );
      }
      worker.pendingCommand = typedLine;
      // A re-activation replaces the deferred; settle the old one so no waiter is stranded.
      worker.commandInjection?.resolve();
      let resolveInjection: () => void = () => {};
      const injected = new Promise<void>((resolve) => { resolveInjection = resolve; });
      worker.commandInjection = { promise: injected, resolve: resolveInjection };
      worker.postInjectionOutputBytes = 0;
      worker.commandInjected = false;
      worker.commandInjectedAt = null;
      worker.lastOutputAt = null;
      worker.lastHumanInputAt = null;
      worker.answerQuietUntil = null;

      // Set initial activity state to match ActivityDetector's initial state ('idle').
      // The onStateChange callback only fires on state *changes*, not on initialization,
      // so we must explicitly set the initial state here.
      worker.activityState = 'idle';
      this.globalActivityCallback?.(sessionId, worker.id, 'idle');

      this.setupWorkerEventHandlers(worker, sessionId, params.resolver, { command, username: params.username, sentinel, cwd: locationPath });
      this.notifyPtyAttached(sessionId, worker.id);
      if (conversationAbsent && startupIntent !== 'deliver-initial-prompt' && params.session.initialPrompt?.trim()) {
        // Only a worker that was meant to get the prompt is worth a warning.
        if (worker.deliverInitialPromptOnActivation) {
          logger.warn(
            { event: 'agent_started_fresh_without_prompt', sessionId, workerId: worker.id, reason: 'conversation_absent' },
            'Agent started a new conversation without the initial prompt',
          );
        } else {
          logger.info(
            { event: 'agent_started_new_conversation', sessionId, workerId: worker.id },
            'Agent started a new conversation',
          );
        }
      }
      return {
        spawned: true,
        startedNewConversation: conversationAbsent || freshStartMarked,
        initialPromptAttached: promptFilePath !== undefined,
      };
    } catch (err) {
      if (err instanceof ActivationSupersededError || this.isActivationOvertaken(worker, params)) {
        const deleted = this.isWorkerDeleted(params.session, worker.id);
        // A restart owns the token and prompt file paths now, and its token is registered under the
        // same worker id: take back only what this activation minted.
        if (mintedToken !== undefined) this.mcpTokenRegistry?.revoke(mintedToken);
        if (deleted) {
          // A write of this activation may have landed after the deletion's own cleanup.
          // Registered as exit work: if the deletion fails, the next start of this id writes after the removal.
          const removal = (async () => {
            if (ownPromptFile) await this.deleteSecretFile(worker.id, ownPromptFile, 'Failed to delete prompt file');
            if (ownTokenFile) await this.deleteSecretFile(worker.id, ownTokenFile, 'Failed to delete MCP token file');
          })();
          this.addExitWork(worker.id, removal);
          await removal;
        } else if (tokenFileWritten) {
          logger.warn(
            { sessionId, workerId: worker.id },
            'An attach gave way to a restart after writing its MCP token file: the token file may hold a revoked token; restart the worker to renew it',
          );
        }
        // The session ending keeps its own answer; any other failure of an
        // overtaken attach is not the worker's, so the attach starts over.
        if (
          err instanceof ActivationSupersededError ||
          err instanceof SessionDeletingError ||
          err instanceof SessionPausingError ||
          err instanceof ServerStoppingError
        ) {
          throw err;
        }
        logger.warn(
          { sessionId, workerId: worker.id, err },
          deleted ? 'A start failed after its worker was deleted' : 'An attach failed after a restart took its worker over',
        );
        throw new ActivationSupersededError();
      }
      if (err instanceof SpawnCwdMissingError) {
        try {
          await this.appendCwdMissingNotification(worker, sessionId, params.resolver, capturedCommand, err);
        } catch (notifyErr) {
          logger.error(
            { workerId: worker.id, sessionId, err: notifyErr },
            'Failed to synthesize spawn-cwd-missing diagnostic message; continuing teardown',
          );
        }
      }
      // Both cleanup calls are null-safe (no-op when nothing was ever set)
      // and never throw (internal failures are logged as warnings) -- see
      // deletePromptFile / revokeAndDeleteMcpToken. Always rethrow the
      // ORIGINAL error unmodified; activation must still fail loudly.
      await this.deletePromptFile(worker);
      await this.revokeAndDeleteMcpToken(worker);
      throw err;
    }
  }

  /**
   * Activate PTY for a terminal worker.
   * Mutates the worker object to add pty.
   */
  async activateTerminalWorkerPty(
    worker: InternalTerminalWorker,
    params: TerminalActivationParams
  ): Promise<{ spawned: boolean }> {
    return this.runPtyActivationInTurn(worker, params, () => this.runTerminalActivation(worker, params));
  }

  /** The body of {@link activateTerminalWorkerPty}. Only that method calls it. */
  private async runTerminalActivation(
    worker: InternalTerminalWorker,
    params: TerminalActivationParams
  ): Promise<{ spawned: boolean }> {
    // Idempotent: If PTY already active, skip
    if (worker.pty !== null) {
      logger.debug(
        { workerId: worker.id, existingPid: worker.pty.pid },
        'Terminal worker PTY already active, skipping activation'
      );
      return { spawned: false };
    }

    const { sessionId, locationPath, repositoryEnvVars } = params;

    // Align outputOffset with file-absolute semantic on revived
    // activation. See activateAgentWorkerPty for the full rationale.
    if (params.revived) {
      worker.outputOffset = await this.workerOutputFileManager.getCurrentOffset(
        sessionId,
        worker.id,
        params.resolver,
      );
      // Load the persisted epoch on revival (see activateAgentWorkerPty).
      worker.epoch = await this.workerOutputFileManager.getEpoch(
        sessionId,
        worker.id,
        params.resolver,
        worker.epoch,
      );
    }

    // additionalEnvVars: repository env vars only
    // Base env (getCleanChildProcessEnv), shell detection, and unset prefix
    // are handled internally by UserMode.spawnPty()
    await this.assertSpawnCwdFn(locationPath, params.username);

    // No await between this check and the spawn (see activateAgentWorkerPty).
    this.assertActivationMayProceed(worker, params);

    const ptyProcess = this.userMode.spawnPty({
      type: 'terminal',
      username: params.username,
      cwd: locationPath,
      additionalEnvVars: repositoryEnvVars,
      cols: 120,
      rows: 30,
    });

    worker.pty = ptyProcess;

    this.setupWorkerEventHandlers(worker, sessionId, params.resolver);
    this.notifyPtyAttached(sessionId, worker.id);
    return { spawned: true };
  }

  /**
   * Setup event handlers for a PTY worker.
   * Stores disposables on the worker for cleanup when worker is killed.
   */
  private setupWorkerEventHandlers(
    worker: InternalPtyWorker,
    sessionId: string,
    resolver: SessionDataPathResolver,
    agentSpawnInfo?: { command: string; username: string; sentinel: string; cwd: string },
  ): void {
    if (!sessionId || sessionId.trim() === '') {
      throw new Error(
        `Cannot setup event handlers: sessionId is required (got: ${sessionId === '' ? 'empty string' : String(sessionId)})`
      );
    }

    if (!worker.pty) {
      throw new Error('Cannot setup event handlers: worker.pty is null');
    }

    const disposables: Disposable[] = [];

    let sentinelDetected = worker.type !== 'agent' || !worker.loginShellSentinel;
    // Carries the tail of the pre-sentinel stream across PTY read boundaries so a
    // sentinel split between two chunks is still detected. Bounded to
    // sentinel.length - 1 characters (the largest partial match possible).
    let preSentinelCarry = '';

    // Sentinel watchdog: the pre-sentinel swallow gate above
    // keeps the worker's output log at 0 bytes forever if the sentinel is
    // never observed, with no other signal to distinguish "stuck" from
    // "just slow". Arm a bounded timer at handler setup (below); on expiry,
    // log an ERROR carrying enough diagnostics (the PTY adapter's native
    // data-callback fire count, buffered/dropped byte counts from the
    // pre-attach buffer, and a sample of the pre-sentinel bytes actually
    // received) to distinguish "native never delivered a byte" from "bytes
    // arrived but never matched" from "the pre-attach cap was hit". Cleared
    // on sentinel detection, on worker exit, and (via `disposables`) on
    // managed kill -- it must never fire after any of those.
    let sentinelWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let preSentinelSample = '';
    const PRE_SENTINEL_SAMPLE_MAX_LEN = 256;
    const clearSentinelWatchdog = (): void => {
      if (sentinelWatchdogTimer !== undefined) {
        clearTimeout(sentinelWatchdogTimer);
        sentinelWatchdogTimer = undefined;
      }
    };
    if (!sentinelDetected) {
      sentinelWatchdogTimer = setTimeout(() => {
        sentinelWatchdogTimer = undefined;
        const diagnostics = worker.pty?.getDataDiagnostics?.();
        logger.error(
          {
            sessionId,
            workerId: worker.id,
            fireCount: diagnostics?.fireCount,
            bufferedBytes: diagnostics?.bufferedBytes,
            droppedBytes: diagnostics?.droppedBytes,
            preSentinelSample: JSON.stringify(preSentinelSample),
          },
          'Login-shell sentinel not detected within timeout; agent worker PTY output may be stuck or lost',
        );
      }, SENTINEL_WATCHDOG_TIMEOUT_MS);
    }
    disposables.push({ dispose: clearSentinelWatchdog });

    const onDataDisposable = worker.pty.onData((rawData) => {
      let data = rawData;

      if (!sentinelDetected && worker.type === 'agent' && worker.loginShellSentinel) {
        const sentinel = worker.loginShellSentinel;
        if (preSentinelSample.length < PRE_SENTINEL_SAMPLE_MAX_LEN) {
          preSentinelSample = (preSentinelSample + data).slice(0, PRE_SENTINEL_SAMPLE_MAX_LEN);
        }
        const haystack = preSentinelCarry + data;
        const idx = haystack.indexOf(sentinel);
        if (idx === -1) {
          preSentinelCarry = haystack.slice(-(sentinel.length - 1));
          return;
        }
        sentinelDetected = true;
        clearSentinelWatchdog();
        preSentinelCarry = '';
        if (worker.pendingCommand && worker.pty) {
          worker.pty.write(worker.pendingCommand + '\r');
          worker.pendingCommand = undefined;
          worker.commandInjected = true;
          worker.commandInjectedAt = Date.now();
          worker.commandInjection?.resolve();
          // "Delivered" for a terminal-agent worker means this injection write
          // occurred while a prompt file was attached to the command. This is
          // delivered=injected, not delivered=received: if the agent binary
          // fails after this write (e.g. command not found), this callback
          // still fires and a future restart will NOT re-deliver. The server
          // cannot observe actual agent receipt; do not approximate it with
          // activity-pattern heuristics.
          if (worker.promptFile !== null) {
            worker.typedInitialPrompt = true;
            this.onInitialPromptInjectedCallback?.(sessionId, worker.id);
          }
        } else {
          // Nothing to type (empty command or no PTY): the injection step is trivially done.
          worker.commandInjected = true;
          worker.commandInjectedAt = Date.now();
          worker.commandInjection?.resolve();
        }
        const afterSentinel = haystack.slice(idx + sentinel.length).replace(/^[\r\n]+/, '');
        worker.loginShellSentinel = undefined;
        if (afterSentinel.length === 0) return;
        data = afterSentinel;
      }

      worker.outputBuffer += data;
      const maxBufferSize = serverConfig.WORKER_OUTPUT_BUFFER_SIZE;
      if (worker.outputBuffer.length > maxBufferSize) {
        worker.outputBuffer = worker.outputBuffer.slice(-maxBufferSize);
      }

      const dataBytes = Buffer.byteLength(data, 'utf-8');
      worker.outputOffset += dataBytes;

      // Readiness input: count output only once the command has been typed (the echo
      // of the typed command is the first such chunk; pre-sentinel bytes never get here).
      // The sentinel/pendingCommand condition is defence in depth: the sentinel gate above
      // already returns for every pre-sentinel chunk, so no test can reach it on its own.
      if (worker.type === 'agent' && !worker.loginShellSentinel && !worker.pendingCommand) {
        worker.postInjectionOutputBytes += dataBytes;
        worker.lastOutputAt = Date.now();
        for (const notify of [...worker.postInjectionOutputWaiters]) notify(data);
      }

      this.workerOutputFileManager.bufferOutput(sessionId, worker.id, data, resolver, worker.epoch);

      if (worker.type === 'agent' && worker.activityDetector) {
        worker.activityDetector.processOutput(data);
      }

      const callbacksSnapshot = Array.from(worker.connectionCallbacks.values());
      for (const callbacks of callbacksSnapshot) {
        callbacks.onData(data, worker.outputOffset, worker.epoch);
      }
    });
    if (onDataDisposable) {
      disposables.push({ dispose: () => onDataDisposable.dispose() });
    }

    const pty = worker.pty;
    const onExitDisposable = pty.onExit(async ({ exitCode, signal }) => {
      // Read before any await below: the facts of the exit are those of this moment.
      const exitedAt = Date.now();
      const { activatedAt, lastHumanInputAt } =
        worker.type === 'agent' ? worker : { activatedAt: null, lastHumanInputAt: null };
      const signalStr = signal !== undefined ? String(signal) : null;
      logger.info({ workerId: worker.id, pid: pty.pid, exitCode, signal: signalStr }, 'Worker exited');

      // Managed stops (killWorker) dispose this listener before killing, so only a
      // server shutdown is left to tell apart from an unexpected exit.
      if (worker.type === 'agent' && !this.serverShuttingDown) {
        logger.warn(
          {
            event: 'agent_worker_exited',
            sessionId,
            workerId: worker.id,
            agentId: worker.agentId,
            exitCode,
            signal: signalStr,
          },
          'Agent worker exited',
        );
      }

      // Sentinel watchdog: the worker exited (naturally, e.g.
      // the agent binary failed to start) before the sentinel was ever
      // detected -- no point logging a stuck-sentinel ERROR for a worker
      // that is already gone. No-op if the watchdog was never armed or
      // already cleared.
      clearSentinelWatchdog();

      // Exit 127 ("command not found") on an agent worker: the typed command
      // line ends the shell with the agent's status, so a missing agent
      // command ends the terminal with 127. The spawn-shell chain failing to
      // start gives the same code. Surface this as a synthesized diagnostic
      // message naming both suspects, hedged (see appendSpawnFailureNotification).
      // Must be awaited BEFORE the rest of teardown: the delegate path
      // never has a WebSocket client attached to trigger a flush, so the
      // bytes must be forced to disk here or they are lost with the
      // pending buffer.
      if (worker.type === 'agent' && exitCode === 127 && agentSpawnInfo) {
        // This listener is a synchronous PTY event callback that nothing
        // awaits (same constraint documented on the revokeAndDeleteMcpToken
        // fire-and-forget call below) -- an unhandled rejection here would
        // propagate out of the async listener and skip every teardown step
        // after this block (detachPty, MCP token revoke, prompt file
        // delete, per-connection and global exit callbacks). Catch and log
        // instead of letting a failure (e.g. a connected client's onData
        // throwing during appendSyntheticOutput's fan-out) abort teardown.
        try {
          await this.appendSpawnFailureNotification(worker, sessionId, resolver, agentSpawnInfo, exitCode);
        } catch (err) {
          logger.error(
            { workerId: worker.id, sessionId, err },
            'Failed to synthesize exit-127 diagnostic message; continuing teardown',
          );
        }
      }

      // Elevated exit 125 BEFORE the login shell printed its sentinel: the
      // inner command's cd guard stopped the shell because the session's
      // directory is gone (it ran after the pre-spawn check, so the directory
      // vanished in between). Deliver the same notification the direct path
      // delivers when it refuses the spawn. The PTY cannot read stderr
      // separately, so exit 125 plus "no sentinel yet" is the contract here.
      if (
        worker.type === 'agent' &&
        exitCode === CWD_FAILED_EXIT_CODE &&
        agentSpawnInfo &&
        !sentinelDetected &&
        shouldElevateForUser(agentSpawnInfo.username)
      ) {
        try {
          await this.appendCwdMissingNotification(
            worker,
            sessionId,
            resolver,
            agentSpawnInfo.command,
            new SpawnCwdMissingError(agentSpawnInfo.cwd, agentSpawnInfo.username),
            exitCode,
          );
        } catch (err) {
          logger.error(
            { workerId: worker.id, sessionId, err },
            'Failed to synthesize cwd-unavailable diagnostic message; continuing teardown',
          );
        }
      }

      // Mark worker as deactivated (PTY no longer running)
      this.detachPty(worker);

      if (worker.type === 'agent') {
        worker.loginShellSentinel = undefined;
        worker.pendingCommand = undefined;
        this.settleReadinessInputs(worker);
        // After the detach: leaving `asking` must not find a terminal to type into.
        this.endActivityDetection(worker, sessionId);
        worker.activityDetector = null;
        // This callback is a synchronous PTY event listener and cannot be
        // awaited by its caller; the next activation of this id waits instead.
        this.startExitFileCleanup(worker);
      }

      const callbacksSnapshot = Array.from(worker.connectionCallbacks.values());
      for (const callbacks of callbacksSnapshot) {
        callbacks.onExit(exitCode, signalStr, 'unexpected');
      }

      // Notify listeners about worker exit
      this.globalWorkerExitCallback?.(sessionId, worker.id, exitCode, 'unexpected');
      this.globalPtyExitCallback?.(
        sessionId,
        worker.id,
        'unexpected',
        worker.type === 'agent' && !this.serverShuttingDown
          ? {
              typedInitialPrompt: worker.typedInitialPrompt,
              exitCode,
              signal: signalStr,
              exitedAt,
              uptimeMs: exitedAt - (activatedAt ?? exitedAt),
              lastHumanInputAt,
            }
          : undefined,
      );
    });
    if (onExitDisposable) {
      disposables.push({ dispose: () => onExitDisposable.dispose() });
    }

    // Store disposables on worker for cleanup
    worker.disposables = disposables;
  }

  /**
   * Append server-authored text directly to a PTY worker's output stream --
   * advances outputOffset, buffers it for file persistence, and fans out to
   * currently-attached connections. Mirrors the post-sentinel-gate tail of
   * the onData handler above, minus the sentinel-detection and
   * activity-detector steps (irrelevant for synthesized text). Does NOT
   * write into the PTY itself -- there is no live PTY left once a worker
   * has exited.
   */
  private appendSyntheticOutput(worker: InternalPtyWorker, sessionId: string, resolver: SessionDataPathResolver, text: string): void {
    worker.outputBuffer += text;
    const maxBufferSize = serverConfig.WORKER_OUTPUT_BUFFER_SIZE;
    if (worker.outputBuffer.length > maxBufferSize) {
      worker.outputBuffer = worker.outputBuffer.slice(-maxBufferSize);
    }
    worker.outputOffset += Buffer.byteLength(text, 'utf-8');
    this.workerOutputFileManager.bufferOutput(sessionId, worker.id, text, resolver, worker.epoch);
    const callbacksSnapshot = Array.from(worker.connectionCallbacks.values());
    for (const callbacks of callbacksSnapshot) {
      callbacks.onData(text, worker.outputOffset, worker.epoch);
    }
  }

  /**
   * Synthesize and deliver the exit-127 diagnostic message for an agent
   * worker. The command token comes from the EXPANDED
   * commandTemplate captured at activation time (`agentSpawnInfo.command`),
   * never from the final sentinel/env-wrapped shell string -- see
   * `extractCommandToken`'s doc for why. Forces the buffered bytes to disk
   * before returning: the delegate path (zero attached clients) has no
   * other trigger that would flush them, and the caller's teardown must not
   * proceed until this is durable (R-c / S2).
   */
  private async appendSpawnFailureNotification(
    worker: InternalAgentWorker,
    sessionId: string,
    resolver: SessionDataPathResolver,
    agentSpawnInfo: { command: string; username: string; sentinel: string },
    exitCode: number,
  ): Promise<void> {
    const commandToken = extractCommandToken(agentSpawnInfo.command);
    const { username } = agentSpawnInfo;

    // Display-only reuse of the SAME builders production spawns with
    // (sentinel-spawn-command.ts is the single source of truth both sides
    // import) -- lets a future investigator immediately tell "wrapper failed
    // pre-sentinel" from "something else failed post-sentinel" without
    // reproducing the investigation. This is a structured-log-only field;
    // the user-facing message built below is unaffected.
    const wrapperCommand = shouldElevateForUser(username)
      ? buildElevatedSentinelCommand(agentSpawnInfo.sentinel)
      : buildDirectSentinelShellCommand(agentSpawnInfo.sentinel, getUnsetEnvPrefix());

    logger.warn(
      { workerId: worker.id, sessionId, command: commandToken, username, exitCode, wrapperCommand },
      'Agent worker exited 127 (command not found); synthesizing diagnostic message on worker output stream',
    );

    const text = buildPtyNotificationText({
      kind: 'internal-agent-spawn-failed',
      tag: 'internal:agent-spawn-failed',
      fields: {
        command: commandToken,
        username,
        exitCode: String(exitCode),
        diagnosis: `usually means a required program is missing for user '${username}': the agent command '${commandToken}', or the spawn shell itself, is not installed or not on PATH`,
        remedy: `install and authenticate the agent CLI for user '${username}', or adjust this agent's command template -- check the server log's wrapperCommand field for this event to see which one was actually attempted`,
      },
      intent: 'triage',
    });

    this.appendSyntheticOutput(worker, sessionId, resolver, text);
    await this.workerOutputFileManager.forceFlush(sessionId, worker.id);
  }

  /**
   * Synthesize and deliver a diagnostic message: the session's working
   * directory was removed after creation. Direct mode refuses the PTY spawn
   * before it starts (`exitCode` 'not-spawned'); elevated mode's inner shell
   * exits CWD_FAILED_EXIT_CODE at its cd guard (that code is passed in). The
   * diagnosis text is identical in both. Agent path only; the terminal path has no diagnostic
   * writer to deliver into (see activateTerminalWorkerPty) and the typed
   * error's own message reaches the caller directly.
   *
   * `command` comes from `capturedCommand`, captured by the caller at
   * `expandTemplate` time -- `worker.pendingCommand` is not yet assigned at
   * the point this fires (that assignment happens after the `spawnPty` call
   * this error pre-empts), so reading it here would always be undefined.
   */
  private async appendCwdMissingNotification(
    worker: InternalAgentWorker,
    sessionId: string,
    resolver: SessionDataPathResolver,
    command: string | undefined,
    err: SpawnCwdMissingError,
    exitCode: number | 'not-spawned' = 'not-spawned',
  ): Promise<void> {
    const text = buildPtyNotificationText({
      kind: 'internal-agent-spawn-failed',
      tag: 'internal:agent-spawn-failed',
      fields: {
        command: extractCommandToken(command ?? ''),
        username: err.username,
        exitCode: String(exitCode),
        diagnosis: `working directory '${err.cwd}' does not exist -- the session's directory was removed after creation`,
        remedy: 'restore the directory, or delete this session and create a new one at a valid path',
      },
      intent: 'triage',
    });

    this.appendSyntheticOutput(worker, sessionId, resolver, text);
    await this.workerOutputFileManager.forceFlush(sessionId, worker.id);
  }

  /**
   * Append the restore-boundary marker: a single plain-text line marking
   * where a PTY worker's underlying process was replaced across a server
   * restart. Plain text, NOT a new
   * `PtyNotificationKind` -- the two notifications above
   * (`appendSpawnFailureNotification` / `appendCwdMissingNotification`)
   * use `buildPtyNotificationText`'s `[internal:...]` tag because they are
   * structured events a client might parse; this marker is purely a
   * human-readable visual separator in the scrollback with no fields to
   * parse, so a wire-level kind would be a schema change with nothing to
   * show for it; `API_SCHEMA_VERSION` stays unchanged by this change (no
   * schema file touched).
   */
  async appendRestoreBoundaryMarker(
    worker: InternalPtyWorker,
    sessionId: string,
    resolver: SessionDataPathResolver,
    restoredAt: Date,
    freshConversation = false,
  ): Promise<void> {
    // A worker that held the fresh-start sentinel before this activation (a converted session)
    // started a NEW conversation; saying "continued" would mislead the reader of the scrollback.
    const ending = freshConversation ? 'new process, new conversation' : 'new process, conversation continued';
    const text = `\r\n── restored after server restart (${formatIsoWithLocalOffset(restoredAt)}) — ${ending} ──\r\n`;
    this.appendSyntheticOutput(worker, sessionId, resolver, text);
    await this.workerOutputFileManager.forceFlush(sessionId, worker.id);
  }

  // ========== Worker I/O ==========

  /**
   * Attach callbacks for a WebSocket connection to a worker.
   * Accepts any stream worker (PTY or embedded-agent) since both expose the
   * same `connectionCallbacks` map shape.
   * @returns Connection ID for later detachment, or null if worker is invalid
   */
  attachCallbacks(worker: InternalPtyWorker | InternalEmbeddedAgentWorker, callbacks: WorkerCallbacks): string {
    const connectionId = crypto.randomUUID();
    worker.connectionCallbacks.set(connectionId, {
      onData: callbacks.onData,
      onExit: callbacks.onExit,
      onActivityChange: callbacks.onActivityChange,
      // Transcript Restore: forwarded like the others. It was MISSING here
      // from the moment `onRestoreInfo` was introduced, which made every
      // `pushRestoreInfoToConnections` call a silent no-op -- the optional
      // call `cb.onRestoreInfo?.(info)` simply found nothing to invoke. The
      // feature still appeared to work because the bootstrap re-delivery in
      // routes.ts sends through the connection's sender directly rather than
      // through this map, and that path is the one the service-layer tests
      // exercise. What never arrived was every PUSH: the `completed: true`
      // flip after `ready` (#1205), and R1's correction of `sdkResumed` down
      // to false. Found by R1's shipping-path E2E, which watched a real
      // socket rather than asking the service what it would have sent.
      onRestoreInfo: callbacks.onRestoreInfo,
    });
    return connectionId;
  }

  /**
   * Detach callbacks for a specific WebSocket connection.
   */
  detachCallbacks(worker: InternalPtyWorker | InternalEmbeddedAgentWorker, connectionId: string): boolean {
    return worker.connectionCallbacks.delete(connectionId);
  }

  /**
   * Write input data to a worker's PTY. `origin` is `server` for text the server types on its own
   * (notices), which does not count as a person's input.
   */
  writeInput(worker: InternalPtyWorker, data: string, origin: InputOrigin = 'human'): boolean {
    if (!worker.pty) {
      logger.warn({ workerId: worker.id }, 'Cannot write input: worker PTY is not active');
      return false;
    }

    // Handle activity detection for agent workers
    const isFocusEvent = data === '\x1b[I' || data === '\x1b[O';
    let typed = false;
    // Read before the detector is told: an Enter or Esc leaves `asking` at once.
    const wasAsking = worker.type === 'agent' && worker.activityState === 'asking';
    if (worker.type === 'agent' && worker.activityDetector) {
      if (data.includes('\r')) {
        worker.activityDetector.clearUserTyping(false);
      } else if (data === '\x1b') {
        worker.activityDetector.clearUserTyping(true);
      } else if (isFocusEvent) {
        // Ignore focus events
      } else {
        typed = true;
      }
    }

    worker.pty.write(data);
    // Marked only once written: text that never reached the terminal is not typing, and no Enter would end it.
    if (typed && worker.type === 'agent') worker.activityDetector?.setUserTyping();
    if (worker.type === 'agent' && origin === 'human' && !isFocusEvent) {
      const now = Date.now();
      worker.lastHumanInputAt = now;
      // Answering a prompt starts the window; every further key renews it.
      if (wasAsking || (worker.answerQuietUntil !== null && now < worker.answerQuietUntil)) {
        worker.answerQuietUntil = now + this.answerQuietMs;
      }
    }
    return true;
  }

  /**
   * Resize a worker's PTY.
   */
  resize(worker: InternalPtyWorker, cols: number, rows: number): boolean {
    if (!worker.pty) {
      logger.warn({ workerId: worker.id }, 'Cannot resize: worker PTY is not active');
      return false;
    }

    worker.pty.resize(cols, rows);
    if (worker.type === 'agent') worker.activityDetector?.resize(cols, rows);
    return true;
  }

  // ========== Worker Recovery ==========

  /**
   * Restore workers from persisted data into InternalWorker format.
   * PTY workers are created with pty: null (will be activated on WebSocket connection).
   * Git-diff workers are fully restored (no PTY needed).
   */
  restoreWorkersFromPersistence(persistedWorkers: PersistedWorker[]): Map<string, InternalWorker> {
    const workers = new Map<string, InternalWorker>();

    // Shared base properties (excluding connectionCallbacks which must be unique per worker)
    const ptyWorkerBase = {
      pty: null,
      outputBuffer: '',
      outputOffset: 0,
      // Placeholder; the authoritative epoch is loaded from the manifest at
      // activation (getEpoch). Never reaches the wire before activation because
      // `output` only flows after the PTY is active and `history` reads the
      // manifest epoch directly.
      epoch: Date.now(),
    };

    for (const pw of persistedWorkers) {
      const base = { id: pw.id, name: pw.name, createdAt: pw.createdAt };
      let worker: InternalWorker;

      switch (pw.type) {
        case 'agent':
          worker = {
            ...base,
            ...ptyWorkerBase,
            connectionCallbacks: new Map(), // Must be unique per worker
            type: 'agent',
            agentId: pw.agentId,
            activityState: 'unknown',
            activityDetector: null,
            postInjectionOutputBytes: 0,
            typedInitialPrompt: false,
            initialPromptAttached: false,
            activatedAt: null,
            commandInjected: false,
            commandInjectedAt: null,
            lastOutputAt: null,
            lastHumanInputAt: null,
            answerQuietUntil: null,
            postInjectionOutputWaiters: new Set(),
            mcpToken: null,
            promptFile: null,
            // Round-trips from PersistedAgentWorker.deliverInitialPromptOnActivation,
            // written at create time by toPersistedWorker, so eligibility
            // survives a server restart.
            deliverInitialPromptOnActivation: pw.deliverInitialPromptOnActivation,
            // Round-trips from PersistedAgentWorker.model/.reasoningEffort so
            // a worker's model/reasoning-effort override survives a server
            // restart (agent-surface.md Ruling 3).
            model: pw.model,
            reasoningEffort: pw.reasoningEffort,
            // Round-trips from PersistedAgentWorker.sdkSessionId so a
            // worker's console-minted conversation id survives
            // a server restart.
            sdkSessionId: pw.sdkSessionId,
          };
          break;
        case 'terminal':
          worker = { ...base, ...ptyWorkerBase, connectionCallbacks: new Map(), type: 'terminal' };
          break;
        case 'git-diff':
          worker = { ...base, type: 'git-diff', baseCommit: pw.baseCommit };
          break;
        case 'file-viewer':
          worker = { ...base, type: 'file-viewer' };
          break;
        case 'embedded-agent':
          worker = {
            ...base,
            type: 'embedded-agent',
            embeddedAgentId: pw.embeddedAgentId,
            subprocess: null,
            stdin: null,
            activityState: 'unknown',
            outputOffset: 0,
            // Placeholder epoch; the authoritative epoch is loaded from the
            // manifest at activation (mirrors the PTY-worker restore path).
            epoch: Date.now(),
            connectionCallbacks: new Map(), // Must be unique per worker
            // Round-trips from PersistedEmbeddedAgentWorker.deliverInitialPromptOnActivation,
            // written at create time by toPersistedWorker, so eligibility
            // survives a server restart.
            deliverInitialPromptOnActivation: pw.deliverInitialPromptOnActivation,
            // Round-trips from PersistedEmbeddedAgentWorker.sdkSessionId so a
            // restored SDK-engine worker retains its session id across a
            // server restart, even though `subprocess`/`stdin` restart null.
            sdkSessionId: pw.sdkSessionId,
            // Round-trips from PersistedEmbeddedAgentWorker.autoCompaction so
            // an explicitly-turned-OFF toggle is not silently re-enabled by a
            // server restart.
            autoCompaction: pw.autoCompaction,
            // Round-trips from PersistedEmbeddedAgentWorker.model/
            // .reasoningEffort/.contextWindowTokens so a worker's
            // model/reasoning-effort/context-window override survives a
            // server restart (agent-surface.md Rulings 3/4).
            model: pw.model,
            reasoningEffort: pw.reasoningEffort,
            contextWindowTokens: pw.contextWindowTokens,
          };
          break;
        default: {
          // Exhaustive check: compile error if new worker type is added
          const _exhaustive: never = pw;
          throw new Error(`Unknown worker type in persistence: ${(_exhaustive as PersistedWorker).type}`);
        }
      }

      workers.set(pw.id, worker);
    }

    return workers;
  }

  // ========== Conversion Utilities ==========

  /**
   * Convert an internal worker to public API format.
   */
  toPublicWorker(worker: InternalWorker): Worker {
    const base = { id: worker.id, name: worker.name, createdAt: worker.createdAt };

    switch (worker.type) {
      case 'agent': {
        const agentWorker: AgentWorker = {
          ...base,
          type: 'agent',
          agentId: worker.agentId,
          activated: worker.pty !== null,
          ...toPublicTerminalAgentModelParams(worker),
        };
        return agentWorker;
      }
      case 'terminal': {
        const terminalWorker: TerminalWorker = { ...base, type: 'terminal', activated: worker.pty !== null };
        return terminalWorker;
      }
      case 'git-diff': {
        const gitDiffWorker: GitDiffWorker = { ...base, type: 'git-diff', baseCommit: worker.baseCommit };
        return gitDiffWorker;
      }
      case 'file-viewer': {
        const fileViewerWorker: FileViewerWorker = { ...base, type: 'file-viewer' };
        return fileViewerWorker;
      }
      case 'embedded-agent': {
        const definition = this.getEmbeddedAgentFn(worker.embeddedAgentId);
        // Effective model/effort resolved through the single writer, which
        // returns `model: undefined` when there is no definition to fall
        // back on -- the wire's "UNKNOWN", not a guessed default.
        const { model, reasoningEffort } = resolveEffectiveModelParams(definition, worker);
        const embeddedAgentWorker: EmbeddedAgentWorker = {
          ...base,
          type: 'embedded-agent',
          embeddedAgentId: worker.embeddedAgentId,
          activated: worker.subprocess !== null,
          autoCompaction: worker.autoCompaction,
          contextWindowTokens: resolveEffectiveContextWindow(definition, worker),
          model,
          reasoningEffort,
          hasParameterOverride: hasEmbeddedAgentParameterOverride(worker),
          ...(worker.mcpServers !== undefined ? { mcpServers: worker.mcpServers } : {}),
        };
        return embeddedAgentWorker;
      }
    }
  }

  /**
   * Convert an internal worker to persisted format.
   */
  toPersistedWorker(worker: InternalWorker): PersistedWorker {
    const base = { id: worker.id, name: worker.name, createdAt: worker.createdAt };

    switch (worker.type) {
      case 'agent': {
        const persistedAgent: PersistedAgentWorker = {
          ...base,
          type: 'agent',
          agentId: worker.agentId,
          pid: worker.pty?.pid ?? null,
          deliverInitialPromptOnActivation: worker.deliverInitialPromptOnActivation,
          model: worker.model,
          reasoningEffort: worker.reasoningEffort,
          sdkSessionId: worker.sdkSessionId,
        };
        return persistedAgent;
      }
      case 'terminal': {
        const persistedTerminal: PersistedTerminalWorker = { ...base, type: 'terminal', pid: worker.pty?.pid ?? null };
        return persistedTerminal;
      }
      case 'git-diff': {
        const persistedGitDiff: PersistedGitDiffWorker = { ...base, type: 'git-diff', baseCommit: worker.baseCommit };
        return persistedGitDiff;
      }
      case 'file-viewer': {
        const persistedFileViewer: PersistedFileViewerWorker = { ...base, type: 'file-viewer' };
        return persistedFileViewer;
      }
      case 'embedded-agent': {
        const persistedEmbeddedAgent: PersistedEmbeddedAgentWorker = {
          ...base,
          type: 'embedded-agent',
          embeddedAgentId: worker.embeddedAgentId,
          pid: worker.subprocess?.pid ?? null,
          deliverInitialPromptOnActivation: worker.deliverInitialPromptOnActivation,
          sdkSessionId: worker.sdkSessionId,
          autoCompaction: worker.autoCompaction,
          model: worker.model,
          reasoningEffort: worker.reasoningEffort,
          contextWindowTokens: worker.contextWindowTokens,
        };
        return persistedEmbeddedAgent;
      }
    }
  }

  /**
   * Get the output buffer for a PTY worker.
   */
  getOutputBuffer(worker: InternalPtyWorker): string {
    return worker.outputBuffer;
  }

  /**
   * Get the activity state for an agent worker.
   */
  getActivityState(worker: InternalAgentWorker): AgentActivityState {
    return worker.activityState;
  }

  /**
   * Detach a PTY worker's PTY reference (set to null) and dispose the
   * underlying PTY resource. Used after killing the PTY to ensure persisted
   * worker PIDs are saved as null.
   *
   * `dispose()` is a backstop here, not the primary release path: for
   * `BunTerminalPtyAdapter`, `dispose()` already ran as part of the adapter's
   * own `subprocess.exited`-triggered `fireExit()` on the common paths (both
   * unexpected exit and managed kill followed by confirmed exit), so this
   * call is typically a no-op idempotent re-check. It matters for the
   * kill-timeout give-up path in `killWorker`, where the PTY did not confirm
   * exit before the timeout elapsed -- calling `dispose()` there forcibly
   * releases the Bun.Terminal master fd instead of leaking it.
   */
  detachPty(worker: InternalPtyWorker): void {
    worker.pty?.dispose?.();
    worker.pty = null;
    try {
      this.onPtyDetachedCallback?.(worker.id);
    } catch (err) {
      logger.warn({ workerId: worker.id, err }, 'The PTY detach callback threw');
    }
  }

  /**
   * Ask whether the conversation an activation is about to continue exists on the agent's side.
   * False, without asking, whenever this activation would not continue a known conversation.
   */
  private async isConversationToContinueAbsent(
    worker: InternalAgentWorker,
    params: AgentActivationParams,
  ): Promise<boolean> {
    if (worker.pty !== null || params.startupIntent !== 'continue') return false;
    if (worker.sdkSessionId === null || isFreshStartSdkSessionId(worker.sdkSessionId)) return false;
    const agent = this.agentManager.getAgent(params.agentId) ?? this.agentManager.getDefaultAgent();
    if (!agent.continueTemplate) return false;
    const answer = await this.askConversationExistence({
      agentId: agent.id,
      sessionId: params.sessionId,
      conversationId: worker.sdkSessionId,
      username: params.username,
      cwd: params.locationPath,
      repositoryEnvVars: params.repositoryEnvVars,
    });
    return answer === 'absent';
  }

  /**
   * Revoke the in-memory MCP token and delete its backing file for an agent
   * worker. Called on every path a terminal-agent PTY can stop existing
   * through: unexpected exit (pty.onExit) and managed kill (killWorker).
   * No-op when the worker never had a token (single-user mode, or the
   * session lacked createdBy at activation). Never throws -- deletion
   * failures are logged as warnings so cleanup never blocks the exit/kill
   * flow (see backend.md "Resource Cleanup").
   */
  private async revokeAndDeleteMcpToken(worker: InternalAgentWorker): Promise<void> {
    const token = worker.mcpToken;
    if (token === null) {
      return;
    }
    worker.mcpToken = null;
    this.mcpTokenRegistry?.revokeByWorker(worker.id);
    await this.deleteSecretFile(worker.id, token, 'Failed to delete MCP token file');
  }

  /**
   * Tell the detector that the terminal's process ended. It reports a state
   * change to listeners; a listener that throws must not stop the exit or kill
   * that is cleaning up after the process.
   */
  private endActivityDetection(worker: InternalAgentWorker, sessionId: string): void {
    try {
      worker.activityDetector?.processEnded();
    } catch (err) {
      logger.error({ sessionId, workerId: worker.id, err }, 'Activity state callback failed as the agent process ended');
    }
  }

  /** Delete a prompt or token file. Never throws: a failure is logged. */
  private async deleteSecretFile(workerId: string, file: WorkerSecretFile, failureMessage: string): Promise<void> {
    try {
      const { exitCode, timedOut } = await rmRecursiveAsUser(file.filePath, file.username, {
        timeoutMs: WORKER_FILE_DELETE_TIMEOUT_MS,
        runAsUserImpl: this.runAsUserImpl,
      });
      // Returned, not thrown: the file may stay behind.
      if (timedOut || exitCode !== 0) {
        logger.warn({ workerId, filePath: file.filePath, exitCode, timedOut }, failureMessage);
      }
    } catch (err) {
      logger.warn({ workerId, filePath: file.filePath, err }, failureMessage);
    }
  }

  private startExitFileCleanup(worker: InternalAgentWorker): void {
    const cleanup = Promise.allSettled([
      this.revokeAndDeleteMcpToken(worker),
      this.deletePromptFile(worker),
    ]).then(() => {
      if (this.exitFileCleanups.get(worker.id) === cleanup) this.exitFileCleanups.delete(worker.id);
    });
    this.exitFileCleanups.set(worker.id, cleanup);
  }

  /**
   * Delete the prompt file written for an agent worker. Called
   * on every path a terminal-agent PTY can stop existing through:
   * unexpected exit (pty.onExit) and managed kill (killWorker). No-op when
   * the worker never had a prompt file. Never throws -- deletion failures
   * are logged as warnings so cleanup never blocks the exit/kill flow.
   */
  private async deletePromptFile(worker: InternalAgentWorker): Promise<void> {
    const promptFile = worker.promptFile;
    if (promptFile === null) {
      return;
    }
    worker.promptFile = null;
    await this.deleteSecretFile(worker.id, promptFile, 'Failed to delete prompt file');
  }

  /**
   * Release everything waiting on an agent worker's readiness inputs: the
   * pending command injection and every post-injection output waiter. Called
   * from both ways a PTY ends (unexpected exit and managed kill) so a pending
   * `waitForWorkerReady` never has to wait for its cap.
   */
  private settleReadinessInputs(worker: InternalAgentWorker): void {
    worker.commandInjection?.resolve();
    for (const notify of [...worker.postInjectionOutputWaiters]) notify();
  }

  /**
   * Kill a worker's PTY process and clean up resources.
   * Awaits PTY process exit to ensure directory handles are released
   * before callers proceed (e.g., git worktree remove).
   */
  async killWorker(worker: InternalWorker, sessionId: string): Promise<void> {
    if (worker.type === 'agent' || worker.type === 'terminal') {
      const pty = worker.pty;

      if (pty) {
        // Dispose old PTY event handlers first
        if (worker.disposables) {
          for (const disposable of worker.disposables) {
            disposable.dispose();
          }
          worker.disposables = undefined;
        }

        // Register exit promise AFTER disposing old listeners
        // to avoid any interference from old disposables
        const exitPromise = new Promise<void>((resolve) => {
          pty.onExit(() => resolve());
        });

        // Construct the exit/timeout race SYNCHRONOUSLY here (registering the
        // setTimeout immediately), before the async descendant-pid snapshot
        // below. The race is only *awaited* further down, after `pty.kill()`.
        // This ordering matters for the fake-timers test
        // ('should resolve with timeout when PTY does not exit'): that test
        // calls `jest.advanceTimersByTime(...)` synchronously right after
        // invoking `killWorker()`, and expects the timer to already be
        // registered at that point. Awaiting the real process-tree read
        // (`listDescendantPidsImpl`) BEFORE constructing this race would
        // defer the `setTimeout` registration past that synchronous call.
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const TIMEOUT_SENTINEL = Symbol('timeout');
        const exitOrTimeout = Promise.race([
          exitPromise.then(() => 'exited' as const),
          new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
            timeoutHandle = setTimeout(() => resolve(TIMEOUT_SENTINEL), PTY_EXIT_TIMEOUT_MS);
          }),
        ]);

        // Snapshot descendant pids BEFORE killing the PTY root. The PTY's
        // root pid is a login shell, not the agent process itself (see
        // sentinel-spawn-command.ts) -- the agent command is typed into
        // that shell like a human user, so job control gives it its OWN
        // process group, separate from the shell's. `pty.kill()` below
        // only reaches the shell's pid/pgid, never the agent's. Snapshotting
        // first (rather than after kill) avoids depending on how quickly a
        // killed shell's children get reparented to init, which would still
        // resolve via ppid=1 but adds a race against the read.
        let descendantPids: number[];
        try {
          descendantPids = await this.listDescendantPidsImpl(pty.pid);
        } catch (err) {
          // Must not abort the rest of killWorker (pty.kill() below) on a
          // process-tree read failure -- that would leak the PTY entirely.
          // Falling back to [] only affects this one kill cycle; any
          // descendant that leaks as a result is still caught by the next
          // kill cycle's own tree walk.
          logger.warn(
            { pid: pty.pid, err },
            'Failed to list descendant pids before kill, proceeding without descendant signaling',
          );
          descendantPids = [];
        }

        // Kill PTY process. SIGHUP, not the default SIGTERM: the PTY root
        // is, for both worker types, the interactive login shell built by
        // `sentinel-spawn-command.ts` (`exec $SHELL -l -c 'echo <sentinel>;
        // exec $SHELL'`), and an interactive POSIX shell ignores SIGTERM by
        // design -- it loses the `exitOrTimeout` race below every time,
        // falling through to the warn and the full `PTY_EXIT_TIMEOUT_MS`
        // wait on every healthy kill. SIGHUP is the signal a real
        // controlling terminal's hangup would send, and it terminates the
        // shell immediately. Descendants (the agent process, not a shell)
        // keep the SIGTERM-then-SIGKILL escalation below unchanged.
        pty.kill('SIGHUP');
        if (descendantPids.length > 0) {
          this.signalPidsImpl(descendantPids, 'SIGTERM');
        }

        // Await exit with timeout to ensure directory handles are released
        try {
          const result = await exitOrTimeout;
          if (result === TIMEOUT_SENTINEL) {
            logger.warn(
              { pid: pty.pid },
              `PTY process did not exit within ${PTY_EXIT_TIMEOUT_MS}ms after kill, proceeding anyway`,
            );
          }
        } finally {
          if (timeoutHandle !== undefined) {
            clearTimeout(timeoutHandle);
          }
        }

        // Escalate: any descendant that ignored/outlived SIGTERM (e.g. the
        // agent process still shutting down) gets SIGKILL. `signalPids`
        // swallows ESRCH, so already-exited descendants are a silent no-op.
        if (descendantPids.length > 0) {
          this.signalPidsImpl(descendantPids, 'SIGKILL');
        }

        // Fire exit notifications for managed kill.
        // The onExit handler in setupWorkerEventHandlers was disposed above,
        // so we must explicitly notify WebSocket connections and global listeners.
        const exitCode = 0; // Managed kills are intentional
        const signal: string | null = null;

        const callbacksSnapshot = Array.from(worker.connectionCallbacks.values());
        for (const callbacks of callbacksSnapshot) {
          callbacks.onExit(exitCode, signal, 'managed');
        }

        this.globalWorkerExitCallback?.(sessionId, worker.id, exitCode, 'managed');
        this.globalPtyExitCallback?.(sessionId, worker.id, 'managed');

        this.detachPty(worker);
        // The exit handler that normally settles readiness was disposed above.
        if (worker.type === 'agent') this.settleReadinessInputs(worker);
      } else {
        // No PTY, just clean up disposables
        if (worker.disposables) {
          for (const disposable of worker.disposables) {
            disposable.dispose();
          }
          worker.disposables = undefined;
        }
      }

      // Dispose activity detector for agent workers; the process has ended.
      if (worker.type === 'agent' && worker.activityDetector) {
        this.endActivityDetection(worker, sessionId);
      }

      // MCP token cleanup runs LAST (and only for agent workers). Deliberately
      // placed after the PTY-kill race above rather than at the top of this
      // method: an early `await` here would defer the `setTimeout(...,
      // PTY_EXIT_TIMEOUT_MS)` registration above past the point where a
      // fake-timers test calls `jest.advanceTimersByTime(...)`, since that
      // call is made synchronously right after invoking `killWorker()` and
      // expects the timer to already be registered.
      if (worker.type === 'agent') {
        await this.revokeAndDeleteMcpToken(worker);
        await this.deletePromptFile(worker);
      }
    }
    // git-diff workers have no PTY to kill
  }
}
