import { access } from 'fs/promises';
import * as path from 'path';
import type { Kysely } from 'kysely';
import type { Database } from '../database/schema.js';
import type {
  Session,
  Worker,
  AgentActivityState,
  CreateSessionRequest,
  CreateWorkerParams,
  WorkerMessage,
  AppServerMessage,
  ExitReason,
  EmbeddedAgentAttachment,
  HookCommandResult,
  EmbeddedAgentSandboxResolution,
} from '@agent-console/shared';
import {
  canReceiveNotifications,
  EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES,
  EMBEDDED_AGENT_IMAGE_MIME_TYPES,
  getAgentParameterCapabilities,
} from '@agent-console/shared';
import type { PausedSession } from '@agent-console/shared';
import type {
  PauseOrigin,
  PersistedSession,
} from '../repositories/persisted-types.js';
import type {
  InternalWorker,
  InternalAgentWorker,
  WorkerCallbacks,
  RestoreInfo,
} from './worker-types.js';
import type { InternalSession, SessionCreationContext } from './internal-types.js';
import { WorkerManager, nullIfSuperseded, type AgentExit, type InputOrigin } from './worker-manager.js';
import { unknownConversationExistence, type AskConversationExistence } from './agents/conversation-existence.js';
import { raceWithTimeout } from '../lib/race-with-timeout.js';
import {
  supportsCurrentConversation,
  unsupportedCurrentConversation,
  type AskCurrentConversation,
  type CurrentConversation,
} from './agents/current-conversation.js';
import { WorkerLifecycleManager, type RestoreWorkerResult } from './worker-lifecycle-manager.js';
import type { UnexpectedAgentExit } from './bootstrap/agent-exit-relay.js';
import type { ManagedStartState, ManagedSessionState, ManagedFolderState } from './bootstrap/managed-session-keeper.js';
import type { ConversionPrepareState } from './conversion-prepare-state.js';
import type { ConversionPrepareService } from './conversion-prepare-service.js';
import {
  EmbeddedAgentWorkerService,
  EmbeddedMessageDeliveryError,
  AGENT_STOPPING_MESSAGE,
  type SendUserMessageResult,
} from './embedded-agent-worker-service.js';
import { spawnAsUser, type SpawnAsUserFn, type runAsUser } from './privilege-elevation.js';
import type { EnsureMemoryDirFn } from '../lib/memory-dir.js';
import type { LookupOsUserFn } from './os-user-lookup.js';
import type { sweepOrphanProcesses } from './orphan-process-sweeper.js';
import type { resolveEmbeddedAgentSandboxConfig } from './embedded-agent-sandbox-config.js';
import { CLAUDE_CODE_AGENT_ID } from './agent-manager.js';
import type { AgentManager } from './agent-manager.js';
import type { EmbeddedAgentManager } from './embedded-agent-manager.js';
import { McpTokenRegistry } from '../mcp/mcp-auth.js';
import type { McpServerPermissionRepository } from '../repositories/mcp-server-permission-repository.js';
import { listAllowedProjectMcpServerPairs, resolveMcpPermissionScope } from '../lib/mcp-server-permissions.js';
import { serverConfig } from '../lib/server-config.js';
import { resolveRepoTemplateName } from '../lib/repository-hook-name.js';
import {
  SessionConversionConflictError,
  SessionDeletingError,
  SessionLifecycleBusyError,
  SessionPausingError,
  ServerStoppingError,
  WorkerRestartInProgressError,
} from '../lib/errors.js';
import { canOperateSession } from '../lib/session-access.js';
import type { NotificationManager } from './notifications/notification-manager.js';
import { filterRepositoryEnvVars } from './env-filter.js';
import { checkFolder, folderCheckerFrom, type FolderChecker } from '../lib/folder-check.js';
import { parseEnvVars } from '../lib/env-parser.js';
import { substituteVariables } from '../lib/template-variables.js';
import { getConfigDir, getServerPid } from '../lib/config.js';
import { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import { writeFileInTrustedDir } from '../lib/trusted-file-write.js';
import { composeDeferredReadMore, composePausedDigest, toPausedDigestEntry, type PausedDigestEntry } from '../lib/paused-digest.js';
import { ConversionHoldRefusedError, ConversionTrustHolds, type ConversionTrustHoldSeams, type RestartMark, SUBMIT_SETTLE_MS } from './conversion-trust-hold.js';
import { StartupQuestionTodo } from './startup-question-todo.js';
import { AgentWaitingLog } from './agent-waiting-log.js';
import { SENDER as CONVERSION_SENDER } from './conversion-message-queue.js';
import { msUntilReady, underFloor, type ReadinessRule } from './worker-readiness.js';
import { PAUSE_DISPOSITION, REFUSAL_DISPOSITION, MAX_DEFERRED_NOTIFICATIONS_PER_SESSION, NOTIFICATION_IDLE_GATE_DEFAULTS, NOTIFICATION_ENTER_DEFAULTS } from './pause-disposition.js';
import { enterAfterTextSettled, type NotificationEnterTiming } from '../lib/enter-after-text-settled.js';
import {
  NotificationOutbox,
  newDeferredRow,
  type NotificationIdleGateOptions,
  type NotificationRetryOptions,
  type OutboxAttemptOptions,
  type TypingGate,
} from './notification-outbox.js';
import type { DeferredWorkerNotificationRecord, DeferredWorkerNotificationRepository } from '../repositories/deferred-worker-notification-repository.js';
import { SqliteDeferredWorkerNotificationRepository } from '../repositories/sqlite-deferred-worker-notification-repository.js';
import {
  buildPtyNotificationText,
  buildReplyInstructions,
  type PtyNotificationParams,
} from '../lib/pty-notification.js';
import {
  computeSessionDataBaseDir,
  InvalidSessionDataScopeError,
  isValidSlug,
  resolveSessionScopePayload,
} from '../lib/session-data-path.js';
import { ApiError, RepositoryNotFoundError, ValidationError } from '../lib/errors.js';
import { TemplateExpansionError } from '../lib/template.js';
import type { UserMode, assertSpawnCwdExists } from './user-mode.js';
import {
  getCurrentBranch as gitGetCurrentBranch,
  isBareRepositoryRoot,
  resolveGitDir,
} from '../lib/git.js';
import type { SessionLifecycleCallbacks, PauseParticipant } from './session-lifecycle-types.js';
import { MessageService } from './message-service.js';
import { InterSessionMessageService } from './inter-session-message-service.js';
import { AnnotationService } from './annotation-service.js';
import { MemoService } from './memo-service.js';
import { PtyMessageInjectionService } from './pty-message-injection-service.js';
import { SessionMetadataService } from './session-metadata-service.js';
import { createLogger } from '../lib/logger.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { WorkerOutputFileManager, type HistoryReadResult, type HistoryRangeResult } from '../lib/worker-output-file.js';
import type { SessionRepository } from '../repositories/index.js';
import type { UserRepository } from '../repositories/user-repository.js';
import type { TodoRepository } from '../repositories/todo-repository.js';
import { resolveRequestUsername, resolveSpawnUsername } from './resolve-spawn-username.js';
import { resolveDisableClaudeAiConnectors } from './resolve-disable-claude-ai-connectors.js';
import type { JobQueue } from '../jobs/index.js';
import { SessionInitializationService } from './session-initialization-service.js';
import type { RunEnvironment } from '../lib/run-identity.js';
import { SessionDeletionService } from './session-deletion-service.js';
import {
  SessionPauseResumeService,
  type PauseSessionOutcome,
  type ResumeSessionOutcome,
  type PauseOptions,
} from './session-pause-resume-service.js';
import { SessionSaveGate } from './session-save-gate.js';
import type { WorktreeService } from './worktree-service.js';
import { hookCallerContextFromOriginSession } from './caller-command-execution.js';
import { sessionSettingsSubject, type SandboxSettingsCheck } from './sandbox-settings-check.js';
import { SessionConverterService, type IsManagedSession, type SharedAccountLookup } from './session-converter-service.js';
import { NULL_USERNAME_LOOKUP, type UsernameLookup, UsernameLookupService } from './username-lookup.js';
import type { RepositoryLookup, RepositoryEnvLookup } from './repository-lookup-types.js';
import {
  isFreshStartSdkSessionId,
  isInitialPromptUnreceived,
  type StartupIntentPreference,
} from './startup-intent.js';
import {
  resolveEffectiveModelParams,
  validateEmbeddedAgentParameterOverride,
  type EmbeddedAgentParameterOverridePatchInput,
} from './embedded-agent-model-params.js';
import { resolveEffectiveContextWindow } from './embedded-agent-context-window.js';
import {
  assertContinueTemplateCarriesParameters,
  normalizeTerminalAgentParameterPatch,
  validateTerminalAgentParameters,
  type TerminalAgentParameterPatch,
} from './terminal-agent-model-params.js';
import { CurrentConversationPoll, type StartCurrentConversationPoll } from './current-conversation-poll.js';
import { registerLiveSessionManager, unregisterLiveSessionManager } from './live-session-managers.js';

/**
 * Callbacks for WebSocket operations.
 * Injected to avoid circular dependency with websocket/routes.ts.
 */
/**
 * Why a notification could not be delivered. `pty-write-failed` and
 * `embedded-delivery-failed` are the shapes a still-live worker can hit
 * transiently; the others mean no worker can receive it.
 */
export type WorkerNotificationFailureReason =
  | 'not-found'
  | 'pty-inactive'
  | 'pty-write-failed'
  | 'embedded-delivery-failed'
  | 'unsupported-worker'
  | 'deferral-failed';

export type WorkerNotificationResult =
  /**
   * `deferred`: the notification was stored instead of attempted. `'paused'`: the session is paused or pausing,
   * and it waits for a resume. `'held'`: the worker is held for a conversion or restarting.
   * `queued: true`: the live worker did not take it yet; it is recorded and the outbox retries it.
   */
  | { ok: true; deferred?: 'paused' | 'held'; queued?: true }
  | { ok: false; error: string; reason: WorkerNotificationFailureReason };

export interface WebSocketCallbacks {
  /** Notify all Worker WebSocket connections for a session that it's being deleted */
  notifySessionDeleted: (sessionId: string) => void;
  /** Notify all Worker WebSocket connections for a session that it's being paused */
  notifySessionPaused: (sessionId: string) => void;
  /** Broadcast a message to all connected app clients */
  broadcastToApp: (msg: AppServerMessage) => void;
  /** Stop a git-diff or file-viewer worker's watch subscriptions, every socket of it (idempotent) */
  stopWorkerWatching: (sessionId: string, workerId: string) => void;
}

const logger = createLogger('session-manager');

/** When the terminal last printed or a person last wrote to it; null when neither happened. */
function lastTerminalActivityAt(worker: InternalAgentWorker): number | null {
  const { lastOutputAt, lastHumanInputAt } = worker;
  if (lastOutputAt === null) return lastHumanInputAt;
  return lastHumanInputAt === null ? lastOutputAt : Math.max(lastOutputAt, lastHumanInputAt);
}

const BARE_SOURCE_REPOSITORY_MESSAGE =
  'a bare source repository has no working tree; open a session on a worktree';

// Re-export worker types for consumers that need them
export type { InternalWorker, InternalPtyWorker } from './worker-types.js';

export type { SessionLifecycleCallbacks, PauseParticipant } from './session-lifecycle-types.js';

type ConversionPrepareSource = Pick<ConversionPrepareState, 'read' | 'forget' | 'recipient' | 'workerEnded'>;
type PrepareReminder = Pick<ConversionPrepareService, 'remindReturnedWorker'>;

export type { RestoreWorkerResult } from './worker-lifecycle-manager.js';

/** The injected runner for a repository's pause / resume command. */
export type ExecuteHookCommand = WorktreeService['executeHookCommand'];

/**
 * One worker's outcome from {@link SessionManager.restartAllAgentWorkers}.
 * `workerType` intentionally omits `'git-diff'` and `'file-viewer'`: those
 * workers run in-process (no PTY, no subprocess) and are silently excluded
 * from this bulk operation, same as before this type existed.
 */
export interface RestartAllAgentWorkersResultEntry {
  sessionId: string;
  workerId: string;
  workerType: 'agent' | 'terminal' | 'embedded-agent';
  outcome: 'restarted' | 'failed' | 'skipped';
  error?: string;
}

/** The entry of a worker a bulk restart found already restarting. */
function skippedAsRestarting(
  sessionId: string,
  workerId: string,
  workerType: 'agent' | 'embedded-agent',
): RestartAllAgentWorkersResultEntry {
  return { sessionId, workerId, workerType, outcome: 'skipped', error: 'Restart already in progress' };
}

/** Aggregate result of {@link SessionManager.restartAllAgentWorkers}. */
export interface RestartAllAgentWorkersResult {
  restarted: number;
  failed: number;
  skipped: number;
  results: RestartAllAgentWorkersResultEntry[];
}

/**
 * Scope for {@link SessionManager.restartAllAgentWorkers}. `'all'` restarts
 * every session's agent workers unconditionally (used by callers that have
 * no caller identity to scope by, e.g. single-user mode or disposable
 * smoke/test instances). `'operableBy'` restricts the operation to the
 * sessions the given `userId` may operate on, per
 * {@link canOperateSession} -- any session outside that scope is silently
 * omitted from the loop and the result, not reported as `skipped`.
 */
export type RestartScope = { kind: 'all' } | { kind: 'operableBy'; userId: string };

/**
 * Default path existence checker using fs.access
 */
async function defaultPathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Agent-worker readiness gate constants (the rule is {@link msUntilReady}).
 * The floor is only a fast path, between the shell's echo of the typed command and an
 * agent's first screen. Measured on 2026-12-27 at 120x30: 217 bytes for the echo alone;
 * 1850 for a logged-in Claude Code at its prompt, 1952 and 1962 logged out, 1363 for its
 * folder-trust question. An agent under the floor is ready after the longer quiet time.
 * Revisit together with a shared "TUI at prompt" detector.
 */
export const WORKER_READY_MIN_OUTPUT_BYTES = 1024;
export const WORKER_READY_SETTLE_MS = 3000;
export const WORKER_READY_QUIET_UNDER_FLOOR_MS = 10_000;
export const WORKER_READY_CAP_MS = 60_000;

export interface WorkerReadinessConfig extends ReadinessRule {
  capMs: number;
}

const CURRENT_CONVERSATION_TIMEOUT_MS = 5_000;

interface SessionManagerOptions {
  userMode: UserMode;
  /** Told of every unexpected exit of a terminal agent, from before the automatic resume on. */
  onUnexpectedAgentExit?: (exit: UnexpectedAgentExit) => void;
  pathExists?: (path: string) => Promise<boolean>;
  /** Folder check for server start and resume. Defaults to `pathExists` when that is injected. */
  checkFolder?: FolderChecker;
  sessionRepository: SessionRepository;
  jobQueue?: JobQueue | null;
  /**
   * Database handle the deletion paths open a transaction on, so a cleanup-job
   * enqueue and the row write commit or roll back together. Optional: without it
   * those paths fall back to two separate writes (and warn), which keeps callers
   * that never inject a database on their previous behaviour.
   */
  db?: Kysely<Database>;
  /**
   * Store for notifications addressed to a paused (or pausing) session's workers.
   * Defaults to the SQLite implementation over `db`; without either, nothing is
   * deferred and such notifications fail as they did before deferral existed.
   */
  deferredNotificationRepository?: DeferredWorkerNotificationRepository;
  /** Overrides for the agent-worker readiness gate ({@link SessionManager.waitForWorkerReady}); production uses the defaults. */
  readiness?: Partial<WorkerReadinessConfig>;
  /** Overrides for the notification outbox's retry timing; production uses `NOTIFICATION_RETRY_DEFAULTS`. */
  notificationRetry?: NotificationRetryOptions;
  /** Overrides for the notification idle gate's timing; production uses `NOTIFICATION_IDLE_GATE_DEFAULTS`. */
  notificationIdleGate?: Partial<NotificationIdleGateOptions>;
  /** Overrides for when a notice's Enter is written; production uses `NOTIFICATION_ENTER_DEFAULTS`. */
  notificationEnter?: Partial<NotificationEnterTiming>;
  /** Overrides for how a held conversion message looks at the CLI; production uses the defaults. */
  conversionTrustHold?: ConversionTrustHoldSeams;
  /** Which sessions the bootstrap config declares; none when omitted. */
  isManagedSession?: IsManagedSession;
  /** Told of an agent that has waited a minute at a question it asks on start-up. */
  onStartupQuestionWaiting?: (sessionId: string, workerId: string) => void;
  /**
   * Human TODO list repository. Session deletion withdraws the session's open
   * session-scoped items through it. Optional: callers that never hold TODO items omit it.
   */
  todoRepository?: TodoRepository;
  agentManager: AgentManager;
  /**
   * Embedded-agent definition registry (used by createWorker to validate an
   * embedded-agent worker's referenced definition and derive its name).
   * Optional: callers that never create embedded-agent workers may omit it and
   * get a null-object default; production (createAppContext) passes the real
   * manager so validation is enforced end-to-end.
   */
  embeddedAgentManager?: Pick<EmbeddedAgentManager, 'getEmbeddedAgent'> &
    // Optional so the many minimal definition fakes in tests keep compiling;
    // production (app-context) always passes the real manager.
    Partial<Pick<EmbeddedAgentManager, 'recordWindowObservation'>>;
  /**
   * Per-worker MCP bearer token registry. Minted at embedded-agent activation
   * and delivered to the loop over stdin; revoked on exit / deactivation.
   * Required (no default): a fresh-registry fallback here previously let a
   * caller silently construct a registry disconnected from the one the
   * `/mcp` route verifies against, breaking MCP token verification with no
   * compile-time or obvious runtime signal. Production (createAppContext)
   * passes the SAME registry `/mcp` verifies against; other callers (tests)
   * that don't exercise the `/mcp` boundary can pass `new McpTokenRegistry()`
   * explicitly.
   */
  mcpTokenRegistry: McpTokenRegistry;
  /**
   * MCP server permission repository (epic #1636 Phase 5 PR-2,
   * docs/design/embedded-agent-sdk-engine.md §4.5's "the approval record";
   * scope-agnostic across repository- and path-keyed sessions). Threaded
   * straight through to `EmbeddedAgentWorkerService` (its `listByScope`
   * read composes a `claude-sdk` activation's `allowedProjectMcpServers`)
   * and read/written directly by `setMcpServerPermissions` below.
   * Optional: callers that never activate a `claude-sdk` embedded-agent
   * worker or record a permission decision may omit it and get a
   * null-object default (`listByScope` returns `[]`, `upsert`/`get`
   * throw) -- production (createAppContext) always passes the real
   * repository.
   */
  mcpServerPermissionRepository?: Pick<McpServerPermissionRepository, 'listByScope' | 'upsert'>;
  /**
   * MCP Streamable-HTTP base URL delivered to the embedded-agent loop in its
   * init message. Defaults to the local server's `/mcp` endpoint.
   */
  getMcpBaseUrl?: () => string;
  /**
   * Test seam for the embedded-agent subprocess spawn helper. Defaults to the
   * real `spawnAsUser` (production). Threaded straight through to
   * `EmbeddedAgentWorkerService` so tests exercising the WS routing layer
   * (routes.ts's `embedded-agent` branch) can drive a full activate() success
   * path without spawning a real subprocess, mirroring the existing
   * `EmbeddedAgentWorkerService` test seam.
   */
  spawnAsUserFn?: SpawnAsUserFn;
  /**
   * Test/polarity seam for the memory layer's single injectable point
   * (`EmbeddedAgentWorkerServiceDeps.ensureMemoryDirFn`); `undefined` leaves
   * the service on its default `prepareMemoryDir`. The billed smoke
   * `scripts/smoke/check-embedded-agent-memory-layer.ts --expect-no-memory`
   * passes `async () => undefined` here.
   */
  ensureMemoryDirFn?: EnsureMemoryDirFn;
  /**
   * Test seam for `EmbeddedAgentWorkerService`'s per-activation sandbox
   * policy resolution (`EmbeddedAgentWorkerServiceDeps.resolveSandboxConfigFn`,
   * Layer 2 PR D2 / #2359's integration test). Threaded straight through;
   * defaults to `EmbeddedAgentWorkerService`'s own default (the real
   * `resolveEmbeddedAgentSandboxConfig`) when omitted -- production and
   * every existing caller are unaffected.
   */
  resolveSandboxConfigFn?: typeof resolveEmbeddedAgentSandboxConfig;
  /**
   * Checks the settings of a created or resumed session's OS user and project,
   * and records the embedded workers' activation findings. Nothing is checked
   * when omitted.
   */
  sandboxSettingsCheck?: SandboxSettingsCheck;
  /**
   * Test seam for WorkerManager's OS user lookup (used to resolve the
   * destination directory for a multi-user-mode MCP token file or prompt
   * file). Threaded straight through to the `WorkerManager`
   * constructor (which already accepts this as an optional param). Defaults
   * to `WorkerManager`'s own default (the real `lookupOsUser`) when omitted
   * -- production and every existing caller are unaffected.
   */
  lookupOsUserFn?: LookupOsUserFn;
  /**
   * Test seam for WorkerManager's `runAsUser`-shaped elevation calls (MCP
   * token file write/delete, prompt file write/delete).
   * Threaded straight through to the `WorkerManager` constructor (which
   * already accepts this as an optional param). Defaults to `WorkerManager`'s
   * own default (the real `runAsUser`) when omitted -- production and every
   * existing caller are unaffected. The prompt-file write runs
   * unconditionally whenever an activated agent worker carries a non-empty
   * `initialPrompt` (not gated on auth mode), so it is on the hot path for
   * any such test -- tests using a synthetic `AGENT_CONSOLE_HOME`
   * (e.g. memfs-backed fixtures) should inject an always-success fake here to
   * avoid the elevation helper's real `Bun.spawn` subprocess touching the
   * real filesystem.
   */
  runAsUserImpl?: typeof runAsUser;
  /**
   * Test seam for WorkerManager's pre-spawn cwd existence check
   * (`assertSpawnCwdExists`, user-mode.ts). Threaded straight through to
   * the `WorkerManager` constructor (which already accepts this as an
   * optional param). Defaults to `WorkerManager`'s own default (the real
   * `assertSpawnCwdExists`) when omitted -- production and every existing
   * caller are unaffected.
   */
  assertSpawnCwdFn?: typeof assertSpawnCwdExists;
  /**
   * Answers "does this worker's conversation exist on the agent's side". `createAppContext` passes
   * the real reader, which spawns a PTY and reads the agent's own record; absent, the answer is
   * always unknown.
   */
  askConversationExistence?: AskConversationExistence;
  /** Which conversation a terminal agent is in; asked before its terminal is stopped. */
  askCurrentConversation?: AskCurrentConversation;
  /** Bound of building that question and getting its answer; production uses the default. */
  currentConversationTimeoutMs?: number;
  /** How often running workers are asked; production uses the default. */
  currentConversationPollIntervalMs?: number;
  /** Test seam for that timer. */
  startCurrentConversationPoll?: StartCurrentConversationPoll;
  /**
   * Test seam for the SESSION_ID marker orphan-process sweep. Defaults to
   * the real `sweepOrphanProcesses`. Threaded through
   * to `SessionInitializationService`, mirroring `spawnAsUserFn` above --
   * unlike `killOrphanWorkers`'s non-elevated fallback (a cheap in-process
   * `process.kill`), `sweepOrphanProcesses` always spawns a real subprocess
   * regardless of `AUTH_MODE`, so tests exercising restart-triggered orphan
   * cleanup that want to avoid that real spawn should inject a fake here.
   */
  sweepOrphanProcessesImpl?: typeof sweepOrphanProcesses;
  /**
   * Run identity and process facts for the startup stored-pid decisions
   * (`SessionInitializationService`). `createAppContext` passes the real one;
   * absent, the identity counts as unknown and nothing reads `/proc` or writes
   * the run record.
   */
  runEnvironment?: RunEnvironment;
  /** User repository for resolving createdBy → username for PTY spawning */
  userRepository?: UserRepository;
  notificationManager?: NotificationManager | null;
  /** In-memory review annotation store. Defaults to a fresh instance if not provided. */
  annotationService?: AnnotationService;
  /** Worker output file management. Defaults to a fresh instance if not provided. */
  workerOutputFileManager?: WorkerOutputFileManager;
  /** Inter-session message file management. Defaults to a fresh instance if not provided. */
  interSessionMessageService?: InterSessionMessageService;
  /** Memo file management. Defaults to a fresh instance if not provided. */
  memoService?: MemoService;
  /** PTY message injection service. Defaults to a new instance wired to this manager. */
  ptyMessageInjectionService?: PtyMessageInjectionService;
  /**
   * Required lookup for repository slug (used for session-data path resolution).
   * See docs/design/session-data-path.md §5.
   */
  repositoryLookup: RepositoryLookup;
  /**
   * Required lookup for repository env vars and worktree index number
   * (used when spawning PTYs for worktree sessions).
   */
  repositoryEnvLookup: RepositoryEnvLookup;
  /**
   * Runs a repository hook command in a worktree. Backs the repository's pause
   * and resume commands. Optional: callers that never run those commands omit
   * it, and pause / resume then run no command. Production (createAppContext)
   * passes `worktreeService.executeHookCommand`.
   */
  executeHookCommand?: ExecuteHookCommand;
  /**
   * Optional lookup used to derive `Session.isShared` server-side. Defaults
   * to a stub that always returns false (safe for tests + the AUTH_MODE=none
   * path where shared sessions are never registered).
   */
  sharedAccountLookup?: SharedAccountLookup;
  /**
   * Optional sync lookup used to derive `Session.createdByUsername`
   * server-side. Defaults to a stub that always returns null (safe for
   * unit tests that don't thread a UserRepository through). Production
   * callers (createAppContext) pass a UsernameLookupService backed by
   * the real UserRepository. SessionManager primes the cache at
   * lifecycle boundaries so sync serialization sees a warm cache.
   */
  usernameLookup?: UsernameLookup;
}

/**
 * Folds attached file paths into the delivery text as a labelled block, so
 * the model can tell an attachment from a path the user typed inline.
 * Exported (pure, no state) so it is directly unit-testable and so its
 * output shape has a single writer.
 *
 * When `supportsImages` is false, an image-mime attachment's
 * path is OMITTED from the block entirely rather than merely annotated as
 * unreadable -- a visible path, plus Bash/run_process access, invited the
 * model to go investigate the file itself (`file`, `strings`, a hand-rolled
 * PNG decoder) instead of accepting attachment-content.ts's
 * CANNOT_VIEW_IMAGES_NOTE at face value. `supportsImages` is threaded in
 * (resolved by the caller from the destination worker's definition) rather
 * than re-derived here from mime type alone, since mime type alone cannot
 * say whether THIS destination can see the image. Non-image attachments are
 * always listed, regardless of `supportsImages` -- they remain legitimately
 * readable through Read/Bash.
 */
const IMAGE_MIME_TYPES: readonly string[] = EMBEDDED_AGENT_IMAGE_MIME_TYPES;

export function composeEmbeddedAgentDeliveryText(
  content: string,
  attachments: EmbeddedAgentAttachment[],
  supportsImages: boolean,
): string {
  const filePaths = attachments
    .filter((a) => supportsImages || !IMAGE_MIME_TYPES.includes(a.mimeType))
    .map((a) => a.path);
  if (filePaths.length === 0) return content;
  const block = ['Attached files:', ...filePaths.map((p) => `- ${p}`)].join('\n');
  return content.length > 0 ? `${content}\n\n${block}` : block;
}

/** A deletion run in flight for a session; `force` covers everything `delete` does. */
interface DeletionInFlight {
  kind: 'delete' | 'force';
  promise: Promise<boolean>;
}

/**
 * A persisted session no server owns and that is not orphaned. The row mappers
 * read a NULL `server_pid` back as `undefined`, so "no owner" is nullish here.
 */
function isPausedRow(persisted: PersistedSession): boolean {
  return (persisted.serverPid === null || persisted.serverPid === undefined) && persisted.recoveryState !== 'orphaned';
}

/** Whose pause stands when several join one: a person's over an agent's, an agent's over the server's. */
const PAUSE_ORIGIN_RANK: Record<PauseOrigin, number> = { server: 0, agent: 1, user: 2 };

/** Write the read-more file atomically, creating its directory through the trusted-dir walker. */
async function writeDeferredReadMore(resolver: SessionDataPathResolver, filePath: string, content: string): Promise<void> {
  await writeFileInTrustedDir(resolver.getTrustedRoot(), filePath, content);
}

export class SessionManager {
  private readonly sessionSaveGate = new SessionSaveGate();
  private sessions: Map<string, InternalSession> = new Map();
  private sessionLifecycleCallbacks?: SessionLifecycleCallbacks;
  private readonly repositoryLookup: RepositoryLookup;
  private readonly repositoryEnvLookup: RepositoryEnvLookup;
  private readonly executeHookCommand?: ExecuteHookCommand;
  private readonly sandboxSettingsCheck?: SandboxSettingsCheck;
  /**
   * Sessions with a pause in flight. The entry exists from before the first
   * worker is killed until the pause settles (success or failure), so every
   * path that would re-activate a worker can refuse while the session is still
   * in memory with its PTYs cleared.
   */
  private readonly pausing = new Map<string, { outcome: Promise<PauseSessionOutcome>; origin: PauseOrigin }>();
  /** Sessions whose deletion is in flight (set before the deletion service's first statement). */
  private readonly deleting = new Map<string, DeletionInFlight>();
  private webSocketCallbacks: WebSocketCallbacks | null = null;
  private readonly conversionHolds: ConversionTrustHolds | null;
  private readonly startupQuestionTodo: StartupQuestionTodo;
  private readonly agentWaitingLog: AgentWaitingLog;
  private workerManager: WorkerManager;
  private workerLifecycleManager: WorkerLifecycleManager;
  private embeddedAgentWorkerService: EmbeddedAgentWorkerService;
  /**
   * Embedded-agent definition registry (interface-segregated to the one
   * lookup this class needs). Held as a field -- not only threaded into the
   * sub-services constructed below -- because the mid-run parameter write
   * (`setEmbeddedAgentParameters`) has to resolve the worker's definition
   * itself, both to validate against its engine capability row and to
   * compose the effective triple it forwards.
   */
  private embeddedAgentDefinitions: Pick<EmbeddedAgentManager, 'getEmbeddedAgent'>;
  /** Terminal agent definitions, read to validate a parameter change (`setTerminalAgentParameters`). */
  private agentDefinitions: Pick<AgentManager, 'getAgent'>;
  private mcpTokenRegistry: McpTokenRegistry;
  private mcpServerPermissionRepository: Pick<McpServerPermissionRepository, 'listByScope' | 'upsert'>;
  /**
   * Global activity / worker-exit callbacks. Stored here (not only forwarded to
   * WorkerManager) so the EmbeddedAgentWorkerService — which is not routed
   * through WorkerManager — observes the same callbacks the PTY path uses.
   */
  private globalActivityCallback?: (sessionId: string, workerId: string, state: AgentActivityState) => void;
  private conversionPrepare?: ConversionPrepareSource;
  private prepareReminder?: PrepareReminder;
  private readonly submitSettleMs: number;
  private globalWorkerExitCallback?: (sessionId: string, workerId: string, exitCode: number, reason: ExitReason) => void;
  private messageService = new MessageService();
  private readonly askConversationExistence: AskConversationExistence;
  private readonly askCurrentConversation: AskCurrentConversation;
  private readonly currentConversationTimeoutMs: number;
  private readonly currentConversationPoll: CurrentConversationPoll<InternalSession>;
  private pathExists: (path: string) => Promise<boolean>;
  private checkFolder: FolderChecker;
  private sessionRepository: SessionRepository;
  private userRepository: UserRepository | null = null;
  private jobQueue: JobQueue | null = null;
  private db: Kysely<Database> | null = null;
  private deferredNotificationRepository: DeferredWorkerNotificationRepository | null = null;
  /** Records and retries a live delivery a worker refused. Null without a store: deliveries are attempted once, as before. */
  private notificationOutbox: NotificationOutbox | null = null;
  private readonly enterTiming: NotificationEnterTiming;
  /** The Enters still to be written after a notice's text. */
  private readonly pendingEnters = new Set<{ workerId: string; written: Promise<boolean>; cancel: () => void }>();
  /**
   * Sessions whose resume has put the session object in memory but whose deferred rows are not flushed yet. The
   * outbox must not drain: what was stored before belongs to the digest and goes first. Keyed by the session object,
   * so a hold of an older incarnation never blocks a newer one.
   */
  private readonly resumeHolds = new Map<string, InternalSession>();

  /** The agent terminals whose agent has started (see {@link onPtyAttached}); keyed by the PTY itself. */
  private readonly readyAgentPtys = new WeakSet<object>();
  private readonly waitingAgentPtys = new WeakSet<object>();
  /** Terminals already logged as ready under the output floor. */
  private readonly underFloorLoggedPtys = new WeakSet<object>();
  /** The agent workers whose terminal shows a question or a permission prompt. */
  private readonly askingAgentWorkers = new WeakSet<object>();
  /** When each agent worker last left `asking`: the bound of a held notice counts from it. */
  private readonly leftAskingAt = new WeakMap<object, number>();
  private readonly idleGate: NotificationIdleGateOptions;

  /** The live session objects whose resume flush has begun (it releases that session's resume hold itself). */
  private readonly resumeFlushStarted = new WeakSet<InternalSession>();
  private readonly readiness: WorkerReadinessConfig;
  /** Cancels of the readiness waits still in flight (see {@link cancelReadinessWaits}). */
  private readonly readinessWaitCancels = new Set<() => void>();
  /** Set by {@link dispose}; once set, no readiness wait is registered (see {@link waitForAgentWorkerReady}). */
  private disposed = false;
  private todoRepository: TodoRepository | null = null;
  private notificationManager: NotificationManager | null = null;
  private interSessionMessageService: InterSessionMessageService;
  private memoService: MemoService;
  private ptyMessageInjectionService: PtyMessageInjectionService;
  private sessionMetadataService: SessionMetadataService;
  private sessionInitializationService: SessionInitializationService;
  private sessionDeletionService: SessionDeletionService;
  private sessionPauseResumeService: SessionPauseResumeService;
  private sessionConverterService: SessionConverterService;
  private usernameLookup: UsernameLookup;
  private sharedAccountLookup: SharedAccountLookup;
  private timerCleanupCallback?: (sessionId: string) => void;
  private pauseParticipants = new Map<string, PauseParticipant>();
  private readonly sessionDeletedListeners: ((sessionId: string) => void)[] = [];
  private readonly onUnexpectedAgentExit: ((exit: UnexpectedAgentExit) => void) | undefined;
  private conditionalWakeupCleanupCallback?: (sessionId: string) => Promise<void>;
  private persistedTimerCleanupCallback?: (sessionId: string) => Promise<void>;
  private processCleanupCallback?: (sessionId: string) => void;
  private branchWatcherCallbacks?: {
    startWatching: (sessionId: string, locationPath: string, currentBranch: string) => Promise<void>;
    stopWatching: (sessionId: string) => void;
  };

  /**
   * Create a SessionManager instance with async initialization.
   * This is the preferred way to create a SessionManager.
   * @param options.jobQueue - JobQueue instance for background cleanup tasks.
   *                           Must be provided for proper cleanup operations.
   */
  static async create(options: SessionManagerOptions): Promise<SessionManager> {
    const manager = new SessionManager(options);
    registerLiveSessionManager(manager);
    await manager.initialize();
    // Only now: a tick must not meet the sessions the server start is still restoring.
    manager.currentConversationPoll.start();
    return manager;
  }

  /**
   * Use SessionManager.create() for async initialization.
   */
  private constructor(options: SessionManagerOptions) {
    const userMode = options.userMode;
    const agentManager = options.agentManager;
    // Null-object default (consistent with the other optional lookups wired in
    // this constructor): callers that never create embedded-agent workers do
    // not have to thread the registry through. Any embedded-agent worker
    // creation under this default resolves to undefined and is rejected as a
    // dangling reference by WorkerLifecycleManager.createWorker.
    const embeddedAgentManager = options.embeddedAgentManager ?? { getEmbeddedAgent: () => undefined };
    this.embeddedAgentDefinitions = embeddedAgentManager;
    this.agentDefinitions = agentManager;
    this.notificationManager = options?.notificationManager ?? null;
    this.userRepository = options?.userRepository ?? null;
    this.repositoryLookup = options.repositoryLookup;
    this.repositoryEnvLookup = options.repositoryEnvLookup;
    this.executeHookCommand = options.executeHookCommand;
    const workerOutputFileManager = options.workerOutputFileManager ?? new WorkerOutputFileManager();
    this.interSessionMessageService = options.interSessionMessageService ?? new InterSessionMessageService();
    this.memoService = options.memoService ?? new MemoService();
    // MCP token registry: constructed BEFORE WorkerManager so both the PTY
    // path (terminal-agent workers, multi-user MCP identity) and the
    // embedded-agent path share the SAME registry instance the `/mcp` route
    // verifies against. Required (no default): every caller must supply the
    // registry explicitly so it can never be silently disconnected from the
    // one `/mcp` verifies against.
    this.mcpTokenRegistry = options.mcpTokenRegistry;
    // Null-object default (same convention as `embeddedAgentManager` above):
    // callers that never activate a claude-sdk embedded-agent worker or
    // record a permission decision do not have to thread a repository
    // through. `upsert`/`get` throw rather than silently no-op -- a caller
    // that DOES reach for them without a real repository configured is a
    // wiring bug, not a legitimate "nothing to do" state.
    this.mcpServerPermissionRepository = options.mcpServerPermissionRepository ?? {
      listByScope: async () => [],
      upsert: async () => {
        throw new Error('SessionManager: mcpServerPermissionRepository not configured');
      },
    };
    this.askConversationExistence = options.askConversationExistence ?? unknownConversationExistence;
    this.askCurrentConversation = options.askCurrentConversation ?? unsupportedCurrentConversation;
    this.currentConversationTimeoutMs = options.currentConversationTimeoutMs ?? CURRENT_CONVERSATION_TIMEOUT_MS;
    this.currentConversationPoll = new CurrentConversationPoll<InternalSession>({
      sessions: () => this.sessions.values(),
      mayRead: (session, worker) => worker.pty !== null && this.mayPoll(session, worker, worker.pty),
      maySave: (session, worker) => this.mayPollSave(session, worker),
      read: (session, worker, shouldWarn) => this.adoptCurrentConversation(session, worker, 'poll', shouldWarn),
      save: (session, worker) => this.saveAdoptedConversation(session, worker),
      intervalMs: options.currentConversationPollIntervalMs,
      startTimer: options.startCurrentConversationPoll,
    });
    this.workerManager = new WorkerManager(
      userMode,
      agentManager,
      workerOutputFileManager,
      this.mcpTokenRegistry,
      options.lookupOsUserFn,
      options.runAsUserImpl,
      undefined,
      undefined,
      (id) => embeddedAgentManager.getEmbeddedAgent(id),
      options.assertSpawnCwdFn,
      (id, session) => {
        // No terminal is started once shutdown has begun: nothing would stop it or record it.
        if (this.disposed) return new ServerStoppingError();
        if (this.isDeleting(id)) return new SessionDeletingError(id);
        if (this.isPausing(id)) return new SessionPausingError(id);
        // Neither marker is set, so the captured session can only have changed by a run that has already finished:
        // a completed pause and a completed deletion both empty the map; the pause leaves this flag, so a map miss
        // without it is a deletion. The object is replaced only by a pause followed by a resume. (Worker membership
        // is no signal: a worker joins the session only after its first activation returns.)
        if (session.endedBy === 'pause') return new SessionPausingError(id);
        const current = this.sessions.get(id);
        if (current === undefined) return new SessionDeletingError(id);
        if (current !== session) return new SessionPausingError(id);
        return null;
      },
      this.askConversationExistence,
      (sessionId, workerId) => this.workerLifecycleManager.isRestartInFlight(sessionId, workerId),
    );
    this.onUnexpectedAgentExit = options.onUnexpectedAgentExit;
    this.registerPtyExitCallback();
    this.workerManager.setOnInitialPromptInjected((sessionId, workerId) => {
      // Fire-and-forget: this callback is invoked synchronously from a PTY
      // onData event listener (see WorkerManager.setupWorkerEventHandlers) and
      // cannot be awaited by its caller. "Delivered" here means the prompt was
      // injected into the PTY, not that the agent process actually received or
      // acted on it -- if the agent binary fails immediately after this
      // write, the flag is still set and a future restart will not
      // re-deliver. Failures are logged, not thrown.
      const session = this.sessions.get(sessionId);
      if (!session || session.initialPromptDelivered) return;
      session.initialPromptDelivered = true;
      this.persistSession(session).catch((err: unknown) => {
        if (err instanceof SessionPausingError) {
          logger.info({ sessionId, workerId }, 'initialPromptDelivered not saved: the session is pausing');
          return;
        }
        if (err instanceof SessionDeletingError) {
          logger.info({ sessionId, workerId }, 'initialPromptDelivered not saved: the session is being deleted');
          return;
        }
        logger.error({ sessionId, workerId, err }, 'Failed to persist initialPromptDelivered after prompt injection');
      });
    });
    this.pathExists = options?.pathExists ?? defaultPathExists;
    // The adapter is only for tests that inject `pathExists`; it goes away when they inject `checkFolder`.
    this.checkFolder = options.checkFolder
      ?? (options.pathExists ? folderCheckerFrom(options.pathExists) : checkFolder);
    this.sessionRepository = options.sessionRepository;
    this.jobQueue = options?.jobQueue ?? null;
    this.db = options?.db ?? null;
    this.deferredNotificationRepository =
      options.deferredNotificationRepository ??
      (this.db ? new SqliteDeferredWorkerNotificationRepository(this.db) : null);
    this.readiness = {
      minOutputBytes: options.readiness?.minOutputBytes ?? WORKER_READY_MIN_OUTPUT_BYTES,
      settleMs: options.readiness?.settleMs ?? WORKER_READY_SETTLE_MS,
      quietUnderFloorMs: options.readiness?.quietUnderFloorMs ?? WORKER_READY_QUIET_UNDER_FLOOR_MS,
      capMs: options.readiness?.capMs ?? WORKER_READY_CAP_MS,
    };
    this.todoRepository = options.todoRepository ?? null;
    this.sandboxSettingsCheck = options.sandboxSettingsCheck;
    this.conversionHolds = this.deferredNotificationRepository
      ? new ConversionTrustHolds({
          ...options.conversionTrustHold,
          repository: this.deferredNotificationRepository,
          todoRepository: this.todoRepository,
          getSession: (id) => this.sessions.get(id),
          isPausing: (id) => this.isPausing(id),
          isSharedUserId: (userId) => this.sharedAccountLookup.isSharedUserId(userId),
          resolveSpawnUsername: (createdBy) => resolveSpawnUsername(createdBy, this.userRepository),
          getRepositoryEnvVars: (id) => this.getWorkerRepositoryEnvVars(id),
          spawnPty: (request) => userMode.spawnPty(request),
          getPathResolver: (session) => this.getPathResolverForSession(session),
          waitForWorkerReady: (sessionId, workerId) => this.waitForWorkerReady(sessionId, workerId),
          writeInput: (sessionId, workerId, data) => this.writeWorkerInput(sessionId, workerId, data, 'server'),
          broadcast: (msg) => this.webSocketCallbacks?.broadcastToApp(msg),
        })
      : null;
    this.startupQuestionTodo = new StartupQuestionTodo({
      todoRepository: this.todoRepository,
      getSession: (id) => this.sessions.get(id),
      isPausing: (id) => this.isPausing(id),
      isDeleting: (id) => this.isDeleting(id),
      isConversionHeld: (sessionId, workerId) => this.conversionHolds?.isHeld(sessionId, workerId) ?? false,
      broadcast: (msg) => this.webSocketCallbacks?.broadcastToApp(msg),
      onStillWaiting: options.onStartupQuestionWaiting,
    });
    this.agentWaitingLog = new AgentWaitingLog({
      getAgentId: (sessionId, workerId) => {
        const worker = this.sessions.get(sessionId)?.workers.get(workerId);
        return worker?.type === 'agent' ? worker.agentId : undefined;
      },
    });

    this.submitSettleMs = options.conversionTrustHold?.submitSettleMs ?? SUBMIT_SETTLE_MS;
    this.idleGate = { ...NOTIFICATION_IDLE_GATE_DEFAULTS, ...options.notificationIdleGate };
    this.enterTiming = { ...NOTIFICATION_ENTER_DEFAULTS, ...options.notificationEnter };
    this.notificationOutbox = this.deferredNotificationRepository
      ? new NotificationOutbox({
          repository: this.deferredNotificationRepository,
          attempt: (sessionId, workerId, params, attemptOpts) =>
            this.attemptLiveDelivery(sessionId, workerId, params, attemptOpts),
          canDrain: (sessionId, workerId) => this.canDrainNotifications(sessionId, workerId),
          workerKind: (sessionId, workerId) => {
            const worker = this.sessions.get(sessionId)?.workers.get(workerId);
            if (!worker) return null;
            if (worker.type === 'embedded-agent') return 'embedded';
            return worker.type === 'agent' ? 'pty' : null;
          },
          isPtyAttached: (sessionId, workerId) => {
            // Asked only about a worker whose kind is 'pty', which is an agent worker.
            const worker = this.sessions.get(sessionId)?.workers.get(workerId);
            if (worker?.type !== 'agent' || worker.pty === null) return false;
            // An agent's terminal is a login shell until the agent has started: text typed then goes to
            // the shell, not the agent.
            return this.isAgentPtyReady(sessionId, worker);
          },
          typingGate: (sessionId, workerId) => this.agentTypingGate(sessionId, workerId),
          neverEvictFrom: CONVERSION_SENDER,
          retry: options.notificationRetry,
          idleGate: this.idleGate,
          lastActivityAt: (sessionId, workerId) => {
            const worker = this.sessions.get(sessionId)?.workers.get(workerId);
            return worker?.type === 'agent' ? lastTerminalActivityAt(worker) : null;
          },
          lastLeftAskingAt: (sessionId, workerId) => {
            const worker = this.sessions.get(sessionId)?.workers.get(workerId);
            return (worker && this.leftAskingAt.get(worker)) ?? null;
          },
          answerQuietUntil: (sessionId, workerId) => {
            const worker = this.sessions.get(sessionId)?.workers.get(workerId);
            return worker?.type === 'agent' ? worker.answerQuietUntil : null;
          },
          submitSettleMs: this.submitSettleMs,
        })
      : null;
    // Agent terminals only report here; embedded workers report to the external callback directly, so
    // nothing here resets their limited retries.
    this.workerManager.setAnswerQuietMs(this.idleGate.answerQuietMs);
    this.workerManager.setGlobalActivityCallback((sessionId, workerId, state) => {
      // Leaving `asking` is the one state change that can open the gate; the outbox's timer covers the rest.
      const worker = this.sessions.get(sessionId)?.workers.get(workerId);
      if (worker) {
        if (state === 'asking') this.askingAgentWorkers.add(worker);
        else if (this.askingAgentWorkers.delete(worker)) {
          this.leftAskingAt.set(worker, Date.now());
          this.notificationOutbox?.kickIfWaiting(sessionId, workerId);
        }
      }
      this.startupQuestionTodo.observe(
        sessionId,
        workerId,
        state,
        worker?.type === 'agent' && (worker.activityDetector?.isStartupQuestion() ?? false),
      );
      this.agentWaitingLog.observe(
        sessionId,
        workerId,
        state,
        () => worker?.type === 'agent' && (worker.activityDetector?.isStartupQuestion() ?? false),
      );
      this.globalActivityCallback?.(sessionId, workerId, state);
    });
    this.workerManager.setOnPtyDetached((workerId) => {
      this.startupQuestionTodo.cancel(workerId);
      this.agentWaitingLog.cancel(workerId);
    });
    // A terminal that attached may be able to take what waited for it.
    this.workerManager.setOnPtyAttached((sessionId, workerId) => this.onPtyAttached(sessionId, workerId));

    // Embedded-agent subprocess lifecycle. Constructed before the
    // WorkerLifecycleManager / deletion / pause services so their
    // `deactivateEmbeddedAgentWorker` dep can route here.
    const getMcpBaseUrl =
      options.getMcpBaseUrl ?? (() => `http://localhost:${serverConfig.PORT}/mcp`);
    this.embeddedAgentWorkerService = new EmbeddedAgentWorkerService({
      getSession: (id) => this.sessions.get(id),
      isSessionPausing: (id) => this.isPausing(id),
      isSessionDeleting: (id) => this.isDeleting(id),
      deletionMark: this.workerManager,
      persistSession: (session) => this.persistSession(session),
      getPathResolver: (session) => this.getPathResolverForSession(session),
      getEmbeddedAgent: (id) => embeddedAgentManager.getEmbeddedAgent(id),
      recordWindowObservation: (id, observation) => embeddedAgentManager.recordWindowObservation?.(id, observation),
      resolveSpawnUsername: (createdBy) => resolveSpawnUsername(createdBy, this.userRepository),
      resolveDisableClaudeAiConnectors: (userId) =>
        resolveDisableClaudeAiConnectors(userId, this.userRepository),
      mcpTokenRegistry: this.mcpTokenRegistry,
      mcpServerPermissionRepository: this.mcpServerPermissionRepository,
      workerOutputFileManager,
      getMcpBaseUrl,
      // The embedded agent's process is not started once shutdown has begun either, checked where it is spawned.
      spawnAsUserFn: (opts) => {
        if (this.disposed) throw new ServerStoppingError();
        return (options.spawnAsUserFn ?? spawnAsUser)(opts);
      },
      ensureMemoryDirFn: options.ensureMemoryDirFn,
      resolveSandboxConfigFn: options.resolveSandboxConfigFn,
      sandboxSettingsCheck: options.sandboxSettingsCheck,
      getGlobalActivityCallback: () => this.globalActivityCallback,
      getGlobalWorkerExitCallback: () => this.globalWorkerExitCallback,
      onSessionUpdated: (session) => this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session)),
      deliverWorkerNotification: (s, w, p) => this.deliverWorkerNotification(s, w, p),
      onWorkerReady: (sessionId, workerId) => this.notificationOutbox?.kick(sessionId, workerId),
      onWorkerIdle: (sessionId, workerId) => this.notificationOutbox?.kickIfWaiting(sessionId, workerId),
      storeNotificationForPausingSession: async (s, w, p, opts) =>
        (await this.storeForPausingSession(s, w, p, opts))?.ok === false,
    });

    // Default to a never-resolves username lookup for the same reason as
    // sharedAccountLookup below: unit tests that construct SessionManager
    // directly do not need to thread a UserRepository through just to
    // satisfy the converter dep. Production callers (createAppContext)
    // pass a UsernameLookupService backed by the real UserRepository.
    this.usernameLookup = options.usernameLookup ?? NULL_USERNAME_LOOKUP;

    // Default to a never-shared lookup when the caller hasn't wired the
    // registry. Production callers (createAppContext) always pass the real
    // SharedAccountRegistry; the fallback exists so unit tests that
    // construct SessionManager directly do not need to thread through the
    // registry just to satisfy the converter dep.
    const sharedAccountLookup = options.sharedAccountLookup ?? { isSharedUserId: () => false };
    this.sharedAccountLookup = sharedAccountLookup;

    this.sessionConverterService = new SessionConverterService({
      repositoryDisplayLookup: {
        getRepositoryDisplayInfo: (repositoryId) => {
          const info = this.repositoryEnvLookup.getRepositoryInfo(repositoryId);
          return info ? { name: info.name, path: info.path } : undefined;
        },
      },
      sharedAccountLookup,
      usernameLookup: this.usernameLookup,
      toPublicWorker: (w) => this.workerManager.toPublicWorker(w),
      toPersistedWorker: (w) => this.workerManager.toPersistedWorker(w),
      getServerPid: () => getServerPid(),
      isServerStopping: () => this.disposed,
      getEmbeddedAgent: (id) => embeddedAgentManager.getEmbeddedAgent(id),
      getPrepareForConversion: (id) => this.conversionPrepare?.read(id) ?? null,
      isManagedSession: options.isManagedSession,
    });

    this.workerLifecycleManager = new WorkerLifecycleManager({
      workerManager: this.workerManager,
      agentManager,
      embeddedAgentManager,
      discardHeldEmbeddedNotifications: (workerId) =>
        this.embeddedAgentWorkerService.discardHeldNotifications(workerId),
      deactivateEmbeddedAgentWorker: (sessionId, workerId) =>
        this.embeddedAgentWorkerService.deactivate(sessionId, workerId),
      whileReplacingEmbeddedAgentWorker: (worker, run) => this.embeddedAgentWorkerService.whileReplacing(worker, run),
      activateEmbeddedAgentWorker: (sessionId, workerId) =>
        this.embeddedAgentWorkerService.activate(sessionId, workerId),
      getWebSocketCallbacks: () => this.webSocketCallbacks,
      notificationManager: this.notificationManager,
      pathExists: this.pathExists,
      getSession: (id) => this.sessions.get(id),
      persistSession: (session, executor) => this.persistSession(session, executor),
      adoptCurrentConversation: async (session, worker) => {
        await this.adoptCurrentConversation(session, worker, 'restart');
      },
      saveGate: this.sessionSaveGate,
      getRepositoryEnvVars: (id) => this.getRepositoryEnvVars(id),
      toPublicSession: (session) => this.toPublicSession(session),
      getJobQueue: () => this.jobQueue,
      db: this.db,
      getSessionLifecycleCallbacks: () => this.sessionLifecycleCallbacks,
      resolveSpawnUsername: (createdBy) => resolveSpawnUsername(createdBy, this.userRepository),
      getPathResolver: (session) => this.getPathResolverForSession(session),
      getSessionScope: (session) => this.getSessionScopeForCleanup(session),
      getPathResolverByPersistedSessionId: async (id) => {
        const persisted = await this.sessionRepository.findById(id);
        if (!persisted) return null;
        try {
          return this.getPathResolverForPersistedSession(persisted);
        } catch {
          // Orphaned / invalid scope — don't fall back to _quick/.
          return null;
        }
      },
      annotationService: options.annotationService ?? new AnnotationService(),
      workerOutputFileManager,
      interSessionMessageService: this.interSessionMessageService,
    });

    this.ptyMessageInjectionService = options.ptyMessageInjectionService
      ?? new PtyMessageInjectionService(
        (sessionId, workerId, data) => this.writeWorkerInput(sessionId, workerId, data),
        (sessionId, workerId) => {
          const s = this.sessions.get(sessionId);
          // A worker being ended stays in the map until its PTY has exited.
          return (
            !!s &&
            s.workers.has(workerId) &&
            !this.workerManager.isWorkerDeleted(s, workerId) &&
            !this.isDeleting(sessionId) &&
            !this.isPausing(sessionId) &&
            // Held by worktree removal while it kills workers, before `deleting` is set.
            this.sessionPauseResumeService.peekLifecycleLockHolder(sessionId) !== 'deletion'
          );
        },
      );

    this.sessionMetadataService = new SessionMetadataService({
      getSession: (id) => this.sessions.get(id),
      isResumeInProgress: (id) => this.sessionPauseResumeService.peekLifecycleLockHolder(id) === 'resume',
      sessionRepository: this.sessionRepository,
      persistSession: (session) => this.persistSession(session),
      toPublicSession: (session) => this.toPublicSession(session),
      getSessionLifecycleCallbacks: () => this.sessionLifecycleCallbacks,
      updateGitDiffWorkersAfterBranchRename: (sessionId) =>
        this.workerLifecycleManager.updateGitDiffWorkersAfterBranchRename(sessionId),
    });

    this.sessionInitializationService = new SessionInitializationService({
      sessionRepository: this.sessionRepository,
      checkFolder: this.checkFolder,
      isSessionInMemory: (id) => this.sessions.has(id),
      db: this.db,
      baseDirForPersistedSession: (persisted) => this.baseDirForPersistedSession(persisted, getConfigDir()),
      getServerPid,
      resolveSpawnUsername: (createdBy) => resolveSpawnUsername(createdBy, this.userRepository),
      sweepOrphanProcessesImpl: options.sweepOrphanProcessesImpl,
      runEnvironment: options.runEnvironment,
    });

    this.sessionDeletionService = new SessionDeletionService({
      getSession: (id) => this.sessions.get(id),
      setSession: (id, session) => this.sessions.set(id, session),
      deleteSessionFromMemory: (id) => {
        // Timers only: the session leaves memory before its row delete, which can still fail and restore it.
        // Ownership of the recorded rows ends in `runDeletion`, once the row is gone.
        this.notificationOutbox?.clearTimers(id);
        this.resumeHolds.delete(id);
        return this.sessions.delete(id);
      },
      saveGate: this.sessionSaveGate,
      sessionRepository: this.sessionRepository,
      workerManager: this.workerManager,
      jobQueue: this.jobQueue,
      db: this.db,
      todoRepository: this.todoRepository,
      notificationManager: this.notificationManager,
      messageService: this.messageService,
      interSessionMessageService: this.interSessionMessageService,
      memoService: this.memoService,
      discardHeldEmbeddedNotifications: (sessionId) =>
        this.embeddedAgentWorkerService.discardHeldNotificationsForSession(sessionId),
      deactivateEmbeddedAgentWorker: (sessionId, workerId) =>
        this.embeddedAgentWorkerService.deactivate(sessionId, workerId),
      getPathResolverForSession: (session) => this.getPathResolverForSession(session),
      getPathResolverForPersistedSession: (persisted) => this.getPathResolverForPersistedSession(persisted),
      getSessionScope: (session) => this.getSessionScopeForCleanup(session),
      getPersistedSessionScope: (persisted) => this.getPersistedSessionScopeForCleanup(persisted),
      getSessionLifecycleCallbacks: () => this.sessionLifecycleCallbacks,
      getWebSocketCallbacks: () => this.webSocketCallbacks,
      getTimerCleanupCallback: () => this.timerCleanupCallback,
      getPersistedTimerCleanupCallback: () => this.persistedTimerCleanupCallback,
      getConditionalWakeupCleanupCallback: () => this.conditionalWakeupCleanupCallback,
      getProcessCleanupCallback: () => this.processCleanupCallback,
      stopBranchWatching: (sessionId) => this.branchWatcherCallbacks?.stopWatching(sessionId),
      resolveSpawnUsername: (createdBy) => resolveSpawnUsername(createdBy, this.userRepository),
      sweepOrphanProcessesImpl: options.sweepOrphanProcessesImpl,
    });

    this.sessionPauseResumeService = new SessionPauseResumeService({
      adoptCurrentConversation: async (session, worker) => {
        await this.adoptCurrentConversation(session, worker, 'pause');
      },
      getSession: (id) => this.sessions.get(id),
      // The resumed object is live before its workers are up and before the flush ran: the outbox stays
      // away until then, so that nothing is typed into a worker that is not ready.
      setSession: (id, session) => {
        this.sessions.set(id, session);
        this.resumeHolds.set(id, session);
      },
      deleteSession: (id) => {
        this.notificationOutbox?.clearSession(id);
        this.resumeHolds.delete(id);
        this.sessions.delete(id);
      },
      saveGate: this.sessionSaveGate,
      sessionRepository: this.sessionRepository,
      workerManager: this.workerManager,
      deactivateEmbeddedAgentWorker: (sessionId, workerId) =>
        this.embeddedAgentWorkerService.deactivate(sessionId, workerId),
      activateEmbeddedAgentWorker: (sessionId, workerId) =>
        this.embeddedAgentWorkerService.activate(sessionId, workerId),
      checkFolder: this.checkFolder,
      getRepositoryEnvVars: (id) => this.getRepositoryEnvVars(id),
      getPathResolverForSession: (session) => this.getPathResolverForSession(session),
      toPublicSession: (session) => this.toPublicSession(session),
      toPersistedSessionWithServerPid: (session, serverPid) => this.toPersistedSessionWithServerPid(session, serverPid),
      persistedToPublicSession: (p) => this.persistedToPublicSession(p),
      getWorkerActivityState: (sessionId, workerId) => this.getWorkerActivityState(sessionId, workerId),
      getSessionLifecycleCallbacks: () => this.sessionLifecycleCallbacks,
      getWebSocketCallbacks: () => this.webSocketCallbacks,
      notificationManager: this.notificationManager,
      messageService: this.messageService,
      userRepository: this.userRepository,
      resolveSpawnUsername,
      startBranchWatching: (sessionId, locationPath, currentBranch) =>
        this.branchWatcherCallbacks?.startWatching(sessionId, locationPath, currentBranch) ?? Promise.resolve(),
      stopBranchWatching: (sessionId) => this.branchWatcherCallbacks?.stopWatching(sessionId),
      getPauseParticipants: () => [
        // Built in, ahead of the registered ones: a pause ends the outbox's timers.
        ['notification-outbox', {
          suspend: (id: string) => this.notificationOutbox?.clearTimers(id),
          resume: () => undefined,
        }] as [string, PauseParticipant],
        ...this.pauseParticipants,
      ],
      isPausing: (id) => this.isPausing(id),
      flushDeferredNotifications: (id, pausedAt) => this.flushDeferredNotifications(id, pausedAt),
      onSessionResumed: (session) => this.checkSandboxSettingsInBackground(session),
      getServerPid,
      hasSessionHookCommand: (kind, session) => this.configuredHookCommand(kind, session) !== undefined,
      runSessionHookCommand: (kind, session, username, callerSessionId) =>
        this.runSessionHookCommand(kind, session, username, callerSessionId),
      appendRestoreBoundaryMarker: (worker, sessionId, resolver, restoredAt, freshConversation) =>
        this.workerManager.appendRestoreBoundaryMarker(worker, sessionId, resolver, restoredAt, freshConversation),
    });
  }

  /**
   * Get the session repository used by this manager.
   * Useful for creating services that need to access session persistence directly.
   */
  getSessionRepository(): SessionRepository {
    return this.sessionRepository;
  }

  /**
   * Initialize sessions from persistence, clean up orphan processes,
   * and auto-resume sessions that were active before the server stopped.
   * Called by SessionManager.create() factory method.
   */
  private async initialize(): Promise<void> {
    const autoResumeSessionIds = await this.sessionInitializationService.initialize();

    // Auto-resume sessions that were active before the server died.
    // Resume sequentially to avoid resource spikes.
    let resumed = 0;
    let failed = 0;
    for (const sessionId of autoResumeSessionIds) {
      try {
        // A server restart resumes workers only; the resume command is for a user resume.
        const outcome = await this.guardResumeHold(sessionId, () =>
          this.sessionPauseResumeService.resumeSession(sessionId, false));
        if (outcome) {
          resumed++;
          logger.info({ sessionId }, 'Auto-resumed previously active session');
        } else {
          failed++;
          logger.error({ sessionId, reason: 'no_session' }, 'Failed to auto-resume session');
        }
      } catch (error) {
        failed++;
        if (error instanceof TemplateExpansionError) {
          logger.error(
            { sessionId, reason: 'agent_command_refused', refusal: error.message },
            'Failed to auto-resume session',
          );
        } else {
          const code = error instanceof ApiError ? error.code : undefined;
          logger.error({ sessionId, ...(code && { code }), err: error }, 'Failed to auto-resume session');
        }
      }
    }

    if (autoResumeSessionIds.length > 0) {
      logger.info({ resumed, failed }, 'Auto-resume completed');
    }

    // Prime username lookup for all in-memory sessions. Sync serialization
    // runs in toPublicSession; priming here ensures a warm cache for
    // subsequent getSession / getAllSessions calls. Cache misses gracefully
    // degrade to null on the wire.
    await this.primeActiveSessionUsernames();
  }

  /**
   * Prime the username lookup cache with all createdBy values from in-memory
   * sessions. Called after initialize/auto-resume and any other path that
   * may load multiple sessions at once.
   */
  async primeActiveSessionUsernames(): Promise<void> {
    if (this.usernameLookup === NULL_USERNAME_LOOKUP) return;
    if (!(this.usernameLookup instanceof UsernameLookupService)) return;
    const createdByIds: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.createdBy) createdByIds.push(session.createdBy);
    }
    await this.usernameLookup.primeMany(createdByIds);
  }

  /**
   * Prime the username lookup cache for a single createdBy value. No-op
   * when the lookup is the null stub or createdBy is undefined.
   */
  private async primeUsernameCache(createdBy: string | null | undefined): Promise<void> {
    if (!createdBy) return;
    if (this.usernameLookup === NULL_USERNAME_LOOKUP) return;
    if (!(this.usernameLookup instanceof UsernameLookupService)) return;
    await this.usernameLookup.prime(createdBy);
  }


  /**
   * Set a global callback for all activity state changes (for dashboard broadcast)
   */
  setGlobalActivityCallback(callback: (sessionId: string, workerId: string, state: AgentActivityState) => void): void {
    // Store then forward: PTY workers observe it via WorkerManager; embedded-agent
    // workers observe it via EmbeddedAgentWorkerService's getGlobalActivityCallback.
    this.globalActivityCallback = callback;
  }

  /**
   * Resolve once the worker can take a pasted notification. Never rejects.
   *
   * - `terminal`, `embedded-agent` and any other non-`agent` type: immediately (a
   *   shell has no prompt to wait for; an embedded agent queues input).
   * - `agent` (PTY): output-quiet readiness, agent-agnostic. Resolves once the command
   *   was typed into the login shell (`commandInjection`) and {@link msUntilReady} says
   *   the terminal has been quiet long enough. Or the cap (`capMs`) elapsed: a warn
   *   is logged and the promise resolves. If the PTY is gone after the injection it
   *   resolves at once (a deferred digest write then fails pty-inactive and is
   *   logged; a waiting notification is not typed into the gone PTY).
   *
   * Basis. The fast path's byte floor keeps the short quiet time from passing in a gap
   * between the shell's echo of the typed command and the agent's first screen (see the
   * measured numbers at {@link WORKER_READY_MIN_OUTPUT_BYTES}); the longer quiet time
   * covers a screen under the floor, or none. The settle window separates a frame still
   * being drawn, or a spinner (a chunk every few tens of ms), from a prompt at rest. The
   * activity detector is not involved: its rate threshold does not fire on a TUI's few
   * large redraws.
   */
  async waitForWorkerReady(sessionId: string, workerId: string): Promise<void> {
    const worker = this.getWorker(sessionId, workerId);
    if (!worker || worker.type !== 'agent') return;
    await this.waitForAgentWorkerReady(sessionId, worker);
  }

  /** {@link waitForWorkerReady} for a worker already in hand (a first activation runs before the worker is in its session). */
  private waitForAgentWorkerReady(sessionId: string, worker: InternalAgentWorker): Promise<'settled' | 'cap'> {
    // After dispose nothing may start a timer or a waiter. The promise stays pending, as a wait cancelled by
    // cancelReadinessWaits does, so no continuation runs against torn-down state.
    if (this.disposed) return new Promise<'settled' | 'cap'>(() => {});

    const workerId = worker.id;
    const { capMs } = this.readiness;

    return new Promise<'settled' | 'cap'>((resolve) => {
      let finished = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const release = (): void => {
        finished = true;
        clearTimeout(settleTimer);
        clearTimeout(capTimer);
        worker.postInjectionOutputWaiters.delete(evaluate);
        this.readinessWaitCancels.delete(release);
      };
      const finish = (outcome: 'settled' | 'cap' = 'settled'): void => {
        if (finished) return;
        release();
        resolve(outcome);
      };
      // Called after the injection, on every post-injection chunk, and on PTY exit.
      const evaluate = (): void => {
        if (finished) return;
        clearTimeout(settleTimer);
        if (!worker.pty) {
          finish();
          return;
        }
        const waitMs = this.msUntilAgentReady(worker);
        if (waitMs === null) return;
        settleTimer = setTimeout(() => {
          this.logReadyUnderFloor(sessionId, worker);
          finish();
        }, waitMs);
      };
      const capTimer = setTimeout(() => {
        logger.warn(
          { sessionId, workerId, ...this.readiness, outputBytes: worker.postInjectionOutputBytes },
          'Agent worker was not ready before a waiting notification or the deferred digest; proceeding',
        );
        finish('cap');
      }, capMs);

      this.readinessWaitCancels.add(release);

      void (worker.commandInjection?.promise ?? Promise.resolve()).then(() => {
        if (finished) return;
        worker.postInjectionOutputWaiters.add(evaluate);
        evaluate();
      });
    });
  }

  /** {@link msUntilReady} for a worker's current terminal. */
  private msUntilAgentReady(worker: InternalAgentWorker): number | null {
    return msUntilReady({
      injectedAt: worker.commandInjectedAt,
      lastOutputAt: worker.lastOutputAt,
      outputBytes: worker.postInjectionOutputBytes,
      now: Date.now(),
      config: this.readiness,
    });
  }

  /** Called when a terminal is found ready: records, once per terminal, that the quiet path decided it. */
  private logReadyUnderFloor(sessionId: string, worker: InternalAgentWorker): void {
    const { pty, commandInjectedAt } = worker;
    const counts = underFloor(worker.postInjectionOutputBytes, this.readiness);
    if (pty === null || commandInjectedAt === null || counts === null) return;
    if (this.underFloorLoggedPtys.has(pty)) return;
    this.underFloorLoggedPtys.add(pty);
    logger.info(
      {
        sessionId,
        workerId: worker.id,
        ...counts,
        quietMs: Date.now() - (worker.lastOutputAt ?? commandInjectedAt),
      },
      'Agent terminal became ready under the output floor',
    );
  }

  /**
   * What an exit of a PTY worker means for its session: broadcast the new activation state and, for an
   * unexpected exit of an agent, save it. Registered by the constructor, before the automatic resume,
   * so that an agent that ends during it is saved too.
   */
  private registerPtyExitCallback(): void {
    this.workerManager.setGlobalPtyExitCallback((sessionId, workerId, reason, agentExit) => {
      const session = this.sessions.get(sessionId);
      if (session) {
        // Broadcast session update with new activation state
        this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));
        // A managed stop saves the session itself; nothing else records an unexpected exit.
        if (reason === 'unexpected' && !this.disposed && session.workers.get(workerId)?.type === 'agent') {
          // The save comes first: it registers the work that the next activation waits for.
          this.persistAfterAgentExit(session, workerId, agentExit);
          if (agentExit) this.onUnexpectedAgentExit?.({ sessionId, workerId, exit: agentExit });
        }
      }
    });
  }

  /**
   * Save the session so the exited worker's stored pid is cleared. When the ended activation typed the
   * initial prompt, the same save also records whether the prompt is still to be delivered, and the next
   * activation of the worker waits for it.
   */
  private persistAfterAgentExit(session: InternalSession, workerId: string, agentExit?: AgentExit): void {
    if (!agentExit?.typedInitialPrompt || this.isPausing(session.id) || this.isDeleting(session.id)) {
      void this.saveAgentExit(session, workerId);
      return;
    }
    this.workerManager.addExitWork(
      workerId,
      this.recordUnreceivedInitialPrompt(session, workerId, agentExit)
        .catch((err: unknown) => {
          logger.error({ sessionId: session.id, workerId, err }, 'Failed to check whether the initial prompt was received');
        })
        .then(() => (this.disposed ? undefined : this.saveAgentExit(session, workerId))),
    );
  }

  /** Put `initialPromptDelivered` back to false when the ended agent shows that nobody received the prompt. */
  private async recordUnreceivedInitialPrompt(
    session: InternalSession,
    workerId: string,
    agentExit: AgentExit,
  ): Promise<void> {
    const worker = session.workers.get(workerId);
    if (worker?.type !== 'agent' || worker.sdkSessionId === null || isFreshStartSdkSessionId(worker.sdkSessionId)) return;
    const { sdkSessionId: conversationId, agentId } = worker;
    const existence = await this.askConversationExistence({
      agentId,
      sessionId: session.id,
      conversationId,
      username: await resolveSpawnUsername(session.createdBy, this.userRepository),
      cwd: session.locationPath,
      repositoryEnvVars: await this.getWorkerRepositoryEnvVars(session.id),
    });
    if (isInitialPromptUnreceived({ ...agentExit, existence })) {
      session.initialPromptDelivered = false;
    }
  }

  /**
   * Ask which conversation the worker's terminal is in and store it as the
   * worker's conversation id. The only writer of an asked id. Never rejects.
   *
   * `trigger` `'pause'` is the pause's own question: it is applied while the
   * session is pausing, and the pause's save carries it. The `'poll'` answer is
   * dropped (null) when the session may no longer be polled; it logs its own
   * unknown answers.
   */
  private async adoptCurrentConversation(
    session: InternalSession,
    worker: InternalAgentWorker,
    trigger: 'pause' | 'restart' | 'poll',
    shouldWarn?: (reason: string) => boolean,
  ): Promise<CurrentConversation | null> {
    const pty = worker.pty;
    if (!pty) return null;
    // Before the question is built: that resolves the user name and the environment.
    if (!supportsCurrentConversation(worker.agentId)) return { kind: 'unknown', reason: 'unsupported' };
    const context = { sessionId: session.id, workerId: worker.id };
    const storedAtStart = worker.sdkSessionId;
    // The bound covers the lookups and the question only: what writes runs after
    // it, so an answer that comes late is never applied.
    const build = async (): Promise<CurrentConversation> =>
      this.askCurrentConversation({
        agentId: worker.agentId,
        sessionId: session.id,
        username: await resolveSpawnUsername(session.createdBy, this.userRepository),
        cwd: session.locationPath,
        ptyPid: pty.pid,
        repositoryEnvVars: await this.getWorkerRepositoryEnvVars(session.id),
        worker,
        shouldWarn,
      });
    const answer = await raceWithTimeout(build(), this.currentConversationTimeoutMs, 'timed out').catch(
      (err: unknown): CurrentConversation => ({
        kind: 'unknown',
        reason: 'unreadable',
        detail: err instanceof Error ? err.message : String(err),
      }),
    );
    // A poll's answer is older than an id stored while it was read, by a restart's own question.
    if (trigger === 'poll' && (worker.sdkSessionId !== storedAtStart || !this.mayPoll(session, worker, pty))) return null;
    if (answer.kind === 'unknown') {
      // An agent that cannot be asked is the ordinary case.
      if (trigger !== 'poll' && answer.reason !== 'unsupported') {
        logger.info({ ...context, reason: answer.reason }, 'The current conversation is unknown');
      }
      return answer;
    }

    // No await between these checks and the assignment.
    if (answer.id === worker.sdkSessionId || isFreshStartSdkSessionId(worker.sdkSessionId)) return answer;
    if (this.sessions.get(session.id)?.workers.get(worker.id) !== worker || worker.pty !== pty) return null;
    if (this.isDeleting(session.id)) return null;
    if (trigger !== 'pause' && this.isPausing(session.id)) return null;
    worker.sdkSessionId = answer.id;

    if (trigger === 'pause') return answer;
    await this.saveAdoptedConversation(session, worker);
    return answer;
  }

  /** Save the session for an adopted id; a failure is remembered for the poll to repeat. Never rejects. */
  private async saveAdoptedConversation(session: InternalSession, worker: InternalAgentWorker): Promise<void> {
    let failed = false;
    await this.persistSession(session).catch((err: unknown) => {
      failed = true;
      logger.warn({ sessionId: session.id, workerId: worker.id, err }, 'Could not save the current conversation');
    });
    if (worker.conversationPoll) worker.conversationPoll.unsaved = failed;
  }

  /** Whether the poll may ask about this worker's terminal, and apply what it is told. */
  private mayPoll(session: InternalSession, worker: InternalAgentWorker, pty: InternalAgentWorker['pty']): boolean {
    return worker.pty === pty && this.mayPollSave(session, worker);
  }

  /** Whether the poll may write for this worker. */
  private mayPollSave(session: InternalSession, worker: InternalAgentWorker): boolean {
    return this.mayTouchWorker(session, worker);
  }

  /**
   * Whether the server may act on this worker on its own: not after dispose, nor while the session
   * pauses or is deleted, or any operation holds its lifecycle lock (a resume, a conversion, a removal).
   */
  private mayTouchWorker(session: InternalSession, worker: InternalWorker): boolean {
    return this.mayTouchSession(session) && session.workers.get(worker.id) === worker;
  }

  /** {@link mayTouchWorker}'s rule about the session, for an action that has no worker yet. */
  private mayTouchSession(session: InternalSession): boolean {
    return (
      !this.disposed &&
      this.sessions.get(session.id) === session &&
      !this.isDeleting(session.id) &&
      !this.isPausing(session.id) &&
      this.sessionPauseResumeService.peekLifecycleLockHolder(session.id) === undefined
    );
  }

  /** Never rejects. */
  private saveAgentExit(session: InternalSession, workerId: string): Promise<void> {
    return this.persistSession(session).catch((err: unknown) => {
      const context = { sessionId: session.id, workerId, err };
      // A pause or a deletion has taken over the row; it must not be written again.
      if (err instanceof SessionPausingError || err instanceof SessionDeletingError) {
        logger.debug(context, 'Skipped saving an agent worker exit');
        return;
      }
      logger.error(context, 'Failed to save the session after an agent worker exit');
    });
  }

  /**
   * Send a message from the user to a worker via API.
   * If fromWorkerId is null, the message is sent as "User".
   */
  async sendMessage(sessionId: string, fromWorkerId: string | null, toWorkerId: string, content: string, attachments?: EmbeddedAgentAttachment[]): Promise<WorkerMessage | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    // The PTY branch and the delivery-text folding below are path-only and
    // predate attachments; derive plain paths so both keep their existing,
    // unchanged behavior. Only the embedded-agent branch forwards the typed
    // attachment array.
    const filePaths = (attachments ?? []).map((a) => a.path);

    const targetWorker = session.workers.get(toWorkerId);
    if (!targetWorker || targetWorker.type === 'git-diff' || targetWorker.type === 'file-viewer') return null;

    let fromWorkerName = 'User';
    let effectiveFromWorkerId = 'user';
    if (fromWorkerId) {
      const fromWorker = session.workers.get(fromWorkerId);
      if (!fromWorker || fromWorker.type === 'git-diff' || fromWorker.type === 'file-viewer') return null;
      fromWorkerName = fromWorker.name;
      effectiveFromWorkerId = fromWorkerId;
    }

    if (targetWorker.type === 'embedded-agent') {
      // Activate-on-delivery via the same idempotent entry point the worker
      // WebSocket open handler and the delegate_to_worktree path use. Safe
      // to call even when already activated (Step 0 of runActivation is an
      // idempotent no-op check).
      // Propagates EmbeddedAgentActivationError (marker) or a plain Error on
      // genuine activation failure -- classification into a user-facing
      // message is the caller's job (REST route / MCP tool), mirroring
      // delegate_to_worktree's own classification.
      if ((await nullIfSuperseded(this.activateEmbeddedAgentWorker(sessionId, toWorkerId))) === null) {
        if (!this.embeddedAgentWorkerService.hasWorker(sessionId, toWorkerId)) return null;
        throw new EmbeddedMessageDeliveryError(AGENT_STOPPING_MESSAGE, 'STOPPING');
      }

      // The start may have ended at another worker under this id: deliver by that one's rules and name.
      const current = this.sessions.get(sessionId)?.workers.get(toWorkerId);
      if (!current) return null;
      if (current.type !== 'embedded-agent') throw new EmbeddedMessageDeliveryError(AGENT_STOPPING_MESSAGE, 'STOPPING');

      // Embedded delivery has no file-attachment concept; fold the
      // attachments into the text as a labelled block (best-effort parity
      // with the PTY branch's typed-lines behavior) so a same-session
      // composer send with files still delivers something meaningful, and
      // so the model can tell an attachment from a path the user typed
      // inline. `supportsImages` is resolved here from the TARGET worker's
      // definition -- claude-sdk has no such capability gate (always
      // image-capable; see attachment-content.ts's buildClaudeSdkUserContent)
      // and an unresolved definition defaults to "supports images" too, so
      // the path-omission below only ever triggers for a KNOWN openai-api
      // definition that has explicitly declared it cannot see images --
      // never as a side effect of a lookup miss.
      const targetDefinition = this.embeddedAgentDefinitions.getEmbeddedAgent(current.embeddedAgentId);
      const supportsImages =
        targetDefinition?.engine === 'openai-api' ? targetDefinition.provider.supportsImages === true : true;
      const deliveryText = composeEmbeddedAgentDeliveryText(content, attachments ?? [], supportsImages);
      // The persisted/broadcast `attachments` field stays the FULL,
      // unfiltered array -- restore re-resolves images from it independently
      // (see embedded-agent-worker-service.ts), so only the delivered TEXT
      // drops the image line, never the attachment record itself.
      const result = await this.sendEmbeddedAgentUserMessage(sessionId, toWorkerId, deliveryText, undefined, attachments);
      if (!result.ok) {
        throw new EmbeddedMessageDeliveryError(result.error, result.code);
      }

      const message: WorkerMessage = {
        id: crypto.randomUUID(),
        sessionId,
        fromWorkerId: effectiveFromWorkerId,
        fromWorkerName,
        toWorkerId,
        toWorkerName: current.name,
        content,
        timestamp: new Date().toISOString(),
      };
      this.messageService.addMessage(message);
      this.webSocketCallbacks?.broadcastToApp({ type: 'worker-message', message });
      return message;
    }

    if (this.conversionHolds?.refusesInput(sessionId, toWorkerId)) throw new ConversionHoldRefusedError();

    const message: WorkerMessage = {
      id: crypto.randomUUID(),
      sessionId,
      fromWorkerId: effectiveFromWorkerId,
      fromWorkerName,
      toWorkerId,
      toWorkerName: targetWorker.name,
      content,
      timestamp: new Date().toISOString(),
    };

    // Inject message parts into target worker's PTY. When the target is parked at
    // an interactive prompt (asking state), the injection service sends ESC first
    // to cancel it so the text is delivered as a normal composer message.
    const isAsking = this.getWorkerActivityState(sessionId, toWorkerId) === 'asking';
    const injected = this.ptyMessageInjectionService.injectMessage(sessionId, toWorkerId, content, filePaths, isAsking);
    if (!injected) return null;

    // Store and broadcast
    this.messageService.addMessage(message);
    this.webSocketCallbacks?.broadcastToApp({ type: 'worker-message', message });

    return message;
  }

  /**
   * Set a global callback for all worker exit events (for notifications)
   */
  setGlobalWorkerExitCallback(callback: (sessionId: string, workerId: string, exitCode: number, reason: ExitReason) => void): void {
    // Store then forward (see setGlobalActivityCallback rationale).
    this.globalWorkerExitCallback = callback;
    this.workerManager.setGlobalWorkerExitCallback(callback);
  }

  // ========== Embedded-agent worker operations ==========

  /**
   * Activate an embedded-agent worker: spawn the loop subprocess and deliver the
   * init handshake. Every activation is restart-semantics (fresh conversation).
   * Throws with a clear message on any failure path.
   */
  async activateEmbeddedAgentWorker(sessionId: string, workerId: string): Promise<void> {
    return this.embeddedAgentWorkerService.activate(sessionId, workerId);
  }

  /**
   * Transcript Restore (#1123 success / #1449 failure) bootstrap re-delivery
   * lookup: the current incarnation's restore result (success -- epoch +
   * message count + repaired tool-call ids -- or failure -- epoch +
   * `failed: true`), or null when there is nothing to say (first-ever
   * activation, or no activation yet). See EmbeddedAgentWorkerService.getRestoreInfo.
   */
  getEmbeddedAgentRestoreInfo(
    _sessionId: string,
    workerId: string,
    // Referenced rather than re-declared: a hand-written copy of this shape
    // does not fail to compile when RestoreInfo gains a field, so the two
    // silently drift -- and this method's value is spread onto the wire.
  ): (RestoreInfo & { epoch: number }) | null {
    return this.embeddedAgentWorkerService.getRestoreInfo(workerId);
  }

  /**
   * This worker's current live incarnation's resolved
   * Embedded Agent sandbox policy, or `null` when there is no live
   * incarnation. See `EmbeddedAgentWorkerService.getEmbeddedAgentSandboxResolution`.
   */
  getEmbeddedAgentSandboxResolution(workerId: string): EmbeddedAgentSandboxResolution | null {
    return this.embeddedAgentWorkerService.getEmbeddedAgentSandboxResolution(workerId);
  }

  /**
   * Forward a user message to an embedded-agent worker's loop. Rejects with
   * `turn in progress` when a turn is already active (v1 does not queue).
   */
  async sendEmbeddedAgentUserMessage(
    sessionId: string,
    workerId: string,
    text: string,
    clientMessageId?: string,
    attachments?: EmbeddedAgentAttachment[],
  ): Promise<SendUserMessageResult> {
    return this.embeddedAgentWorkerService.sendUserMessage(sessionId, workerId, text, clientMessageId, attachments);
  }

  /**
   * Deliver a system-originated notification to an embedded-agent worker's
   * loop as an ordinary user turn, but persist it with a `notification` marker
   * so the client can render it distinctly from a real user/API message.
   * `params` is the structured PTY-notification params type (never a
   * pre-composed string) -- see docs/design/embedded-agent-worker.md and
   * pty-notification.ts. `opts.replyToSessionId`, when set, appends the
   * standard reply-instructions block to the delivered/persisted text without
   * affecting `notification.kind`/`summary` (those derive from `params` only).
   */
  async sendEmbeddedAgentSystemNotification(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts?: { replyToSessionId?: string; sourceId?: string; whenBusy?: 'refuse' },
  ): Promise<SendUserMessageResult> {
    return this.embeddedAgentWorkerService.sendSystemNotification(sessionId, workerId, params, opts);
  }

  /**
   * Single delivery seam for a structured notification (internal-timer,
   * internal-conditional-wakeup, internal-message, ...) to ANY worker kind
   * eligible per `canReceiveNotifications` (agent/embedded-agent).
   * Callers (the timer/conditional-wakeup callbacks in app-context.ts,
   * send_session_message in mcp-server.ts) no longer branch on the target
   * worker's kind themselves -- this method does it once.
   *
   * - agent: writes to its PTY via writePtyNotification. Never throws --
   *   failures are reported via the return value, matching the best-effort
   *   semantics those direct calls already had.
   * - embedded-agent: delegates to sendEmbeddedAgentSystemNotification,
   *   which activates a dormant worker on delivery. A busy worker refuses a
   *   stored notice (the outbox keeps its row and retries); a notice that is
   *   not stored (R3) is queued in memory instead.
   * - Any other worker kind (a plain terminal included), or an unresolved
   *   session/worker: `{ ok: false }`, with nothing written.
   *
   * `opts.replyToSessionId` is consumed by both worker paths: the embedded-agent
   * branch composes its reply instructions, and the agent branch writes the
   * reply-instructions block itself once the text was accepted. A caller must
   * not append a second block.
   */
  async deliverWorkerNotification(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    /**
     * `onSubmitted`: an agent worker's Enter has been written; not called for any other delivery.
     * `immediateOnly`: attempt once, record nothing on the live path, report a refusal as before.
     * `replaceSourceId`: replace this worker's waiting notices that carry the same `sourceId`.
     */
    opts: {
      replyToSessionId?: string;
      sourceId?: string;
      onSubmitted?: () => void;
      immediateOnly?: true;
      replaceSourceId?: true;
    } = {},
  ): Promise<WorkerNotificationResult> {
    // (0) A held or restarting worker takes nothing typed: every kind is stored, whatever its pause disposition.
    const holds = this.conversionHolds;
    if (holds?.storesNotifications(sessionId, workerId)) {
      const held = await holds.storeWhileHeld(sessionId, workerId, () =>
        this.deferWorkerNotification(sessionId, workerId, params, opts, undefined),
      );
      // A pause in flight outlasts the hold: the row then waits for a resume.
      if (held) return held.ok && !this.isPausing(sessionId) ? { ok: true, deferred: 'held' } : held;
    }

    // (1) A pause in flight: the session is still in memory with its workers
    // going down, so a live delivery would fail. Store what the disposition
    // table says to store; anything else keeps today's failure.
    if (this.isPausing(sessionId)) {
      const deferred = await this.storeForPausingSession(sessionId, workerId, params, opts);
      if (deferred) return deferred;
    }

    // (2) Live session: unchanged below. (3) Not in memory: a paused session
    // still has a place to put it.
    if (!this.sessions.has(sessionId)) {
      const paused = await this.deferToPausedSession(sessionId, workerId, params, opts);
      if (paused) return paused;
    }

    const session = this.getSession(sessionId);
    const worker = session?.workers.find((w) => w.id === workerId);
    if (!session || !worker) {
      return { ok: false, error: `Worker ${workerId} not found in session ${sessionId}`, reason: 'not-found' };
    }
    if (!canReceiveNotifications(worker)) {
      return this.attemptLiveDelivery(sessionId, workerId, params, opts);
    }

    // Record, deliver, delete on success, retry a refusal. Without a store, for a kind that is not kept,
    // or when the caller asked for a single attempt, the delivery is attempted once as before.
    // A session that is pausing or being deleted records nothing: the pause step above already stored what the
    // disposition table keeps, and the rest keeps today's refusal.
    const outbox = this.notificationOutbox;
    if (
      !outbox ||
      opts.immediateOnly ||
      REFUSAL_DISPOSITION[params.kind] === 'fail' ||
      this.isPausing(sessionId) ||
      this.isDeleting(sessionId)
    ) {
      return this.attemptLiveDelivery(sessionId, workerId, params, opts);
    }
    return outbox.submit({
      sessionId,
      workerId,
      params,
      replyToSessionId: opts.replyToSessionId,
      sourceId: opts.sourceId,
      replaceSourceId: opts.replaceSourceId,
      onSubmitted: opts.onSubmitted,
    });
  }

  /**
   * One delivery attempt straight to a live worker, recording nothing. Agent workers get the text
   * typed into their PTY (and, for a reply-able message, the reply instructions); an embedded-agent worker is activated on
   * delivery. Never throws: failures are the return value.
   */
  private async attemptLiveDelivery(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: OutboxAttemptOptions,
  ): Promise<WorkerNotificationResult> {
    const session = this.getSession(sessionId);
    const worker = session?.workers.find((w) => w.id === workerId);
    if (!session || !worker) {
      return { ok: false, error: `Worker ${workerId} not found in session ${sessionId}`, reason: 'not-found' };
    }

    if (worker.type === 'agent') {
      // The Enter goes to the terminal that took the text, or nowhere.
      let tookText: unknown = null;
      const writeInput = (data: string): boolean => {
        const current = this.getWorker(sessionId, workerId);
        const pty = current && 'pty' in current ? current.pty : null;
        if (tookText !== null && pty !== tookText) return false;
        const written = this.writeWorkerInput(sessionId, workerId, data, 'server');
        if (written) tookText ??= pty;
        return written;
      };
      try {
        if (!writeInput(buildPtyNotificationText(params))) {
          return { ok: false, error: 'PTY write rejected: worker PTY is not active', reason: 'pty-inactive' };
        }
        const agent = this.sessions.get(sessionId)?.workers.get(workerId);
        if (agent?.type === 'agent') {
          const written = this.enterWhenSettled(sessionId, agent, writeInput, params.kind, opts);
          opts.onEnterPending?.(written);
        }
        if (opts.replyToSessionId) {
          // After the text was accepted only: a refused notice must not leave instructions behind.
          try {
            this.writeWorkerInput(sessionId, workerId, buildReplyInstructions(opts.replyToSessionId), 'server');
          } catch (notifyErr) {
            logger.warn({ sessionId, workerId, err: notifyErr }, 'Reply instructions write failed');
          }
        }
        return { ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : 'PTY notification failed';
        logger.warn({ sessionId, workerId, err }, 'Failed to deliver PTY notification');
        return { ok: false, error, reason: 'pty-write-failed' };
      }
    }

    if (worker.type === 'embedded-agent') {
      const result = await this.sendEmbeddedAgentSystemNotification(sessionId, workerId, params, opts);
      if (!result.ok) {
        return { ok: false, error: result.error, reason: 'embedded-delivery-failed' };
      }
      if ('taken' in result && result.taken) opts.onTakenPending?.(result.taken);
      return { ok: true };
    }

    return {
      ok: false,
      error: `Worker ${workerId} in session ${sessionId} cannot receive notifications`,
      reason: 'unsupported-worker',
    };
  }

  /** Write the Enter of the notice just typed once its text has settled. Resolves with whether it was written. */
  private enterWhenSettled(
    sessionId: string,
    worker: InternalAgentWorker,
    writeInput: (data: string) => boolean,
    kind: PtyNotificationParams['kind'],
    opts: OutboxAttemptOptions,
  ): Promise<boolean> {
    const pty = worker.pty;
    let resolve!: (written: boolean) => void;
    const written = new Promise<boolean>((r) => { resolve = r; });
    const entry = { workerId: worker.id, written, cancel: (): void => {} };
    this.pendingEnters.add(entry);
    entry.cancel = enterAfterTextSettled({
      waiters: worker.postInjectionOutputWaiters,
      timing: this.enterTiming,
      isTerminalGone: () => worker.pty === null || worker.pty !== pty,
      mayWrite: () =>
        !this.isPausing(sessionId) && !this.isDeleting(sessionId) && this.sessions.get(sessionId)?.workers.get(worker.id) === worker,
      activityState: () => worker.activityState,
      writeEnter: () => writeInput('\r'),
      log: logger,
      logContext: { sessionId, workerId: worker.id, kind, rowId: opts.rowId },
      onDone: (entered) => {
        this.pendingEnters.delete(entry);
        resolve(entered);
        if (entered) opts.onSubmitted?.();
      },
    });
    return written;
  }

  /**
   * Store a notification for a worker of a session that is pausing, if the
   * disposition table says to. `null` when nothing was stored (not a
   * notification-capable worker, a kind that is not deferred, or no store).
   *
   * Recorded through the outbox without waiting for a delivery in flight to the worker, which a pause
   * may be waiting on. The outbox owns the row if the session is still in memory by then; a pause that has
   * removed it leaves the row to the resume digest. It delivers it itself if the pause failed, and
   * `queued` says so.
   */
  private async storeForPausingSession(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: { replyToSessionId?: string; sourceId?: string; queuedAt?: string; onSubmitted?: () => void },
  ): Promise<WorkerNotificationResult | null> {
    const worker = this.sessions.get(sessionId)?.workers.get(workerId);
    if (!worker || !canReceiveNotifications(this.workerManager.toPublicWorker(worker))) return null;
    if (PAUSE_DISPOSITION[params.kind] !== 'defer') {
      logger.warn(
        { sessionId, workerId, kind: params.kind, disposition: PAUSE_DISPOSITION[params.kind] },
        'Notification of a kind that is not deferred arrived while the session is pausing',
      );
      return null;
    }
    const outbox = this.notificationOutbox;
    if (!outbox) return null;
    const recorded = await outbox.recordWaiting(
      {
        sessionId,
        workerId,
        params,
        replyToSessionId: opts.replyToSessionId,
        sourceId: opts.sourceId,
        queuedAt: opts.queuedAt,
        onSubmitted: opts.onSubmitted,
      },
      () => this.sessions.has(sessionId),
    );
    if (!recorded.ok) return recorded;
    const pausing = this.isPausing(sessionId);
    logger.info({ sessionId, workerId, kind: params.kind, pausing }, 'Deferred a notification for a pausing session');
    // The pause is over and the session is live: it failed, and the notice is the outbox's to deliver now.
    if (!pausing && this.sessions.has(sessionId)) {
      outbox.kick(sessionId, workerId);
      return { ok: true, queued: true };
    }
    return { ok: true, deferred: 'paused' };
  }

  /**
   * A persisted session that is paused, as far as notification delivery is
   * concerned: no owning server, not orphaned, and `workerId` is one of its
   * notification-capable workers. `null` for anything else (deleted, orphaned,
   * unknown or non-capable worker), which the caller reports as `not-found`.
   */
  private async findPausedNotificationTarget(sessionId: string, workerId: string): Promise<PersistedSession | null> {
    const persisted = await this.sessionRepository.findById(sessionId);
    if (!persisted || !isPausedRow(persisted)) return null;
    const worker = this.persistedToPublicSession(persisted).workers.find((w) => w.id === workerId);
    if (!worker || !canReceiveNotifications(worker)) return null;
    return persisted;
  }

  /**
   * Step (3) of {@link deliverWorkerNotification}. Returns the result to hand
   * back, or `null` to let the caller continue to the live path (the session
   * came back into memory while we were reading it).
   */
  private async deferToPausedSession(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: { replyToSessionId?: string; sourceId?: string },
  ): Promise<WorkerNotificationResult | null> {
    const persisted = await this.findPausedNotificationTarget(sessionId, workerId);
    // Resumed while the row was being read: the live path owns it now.
    if (this.sessions.has(sessionId)) return null;
    if (!persisted) return null;

    const disposition = PAUSE_DISPOSITION[params.kind];
    if (disposition !== 'defer') {
      logger.warn(
        { sessionId, workerId, kind: params.kind, disposition },
        'Notification of a kind that is not deferred arrived for a paused session; dropped',
      );
      return { ok: false, error: `Worker ${workerId} not found in session ${sessionId}`, reason: 'not-found' };
    }
    return this.deferWorkerNotification(sessionId, workerId, params, opts, persisted.pausedAt);
  }

  /**
   * Store the notification for the resume digest. `null` when there is no
   * store to put it in, so the caller falls back to today's behaviour.
   */
  private async deferWorkerNotification(
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: { replyToSessionId?: string; sourceId?: string; queuedAt?: string },
    pausedAt: string | undefined,
  ): Promise<WorkerNotificationResult | null> {
    const repository = this.deferredNotificationRepository;
    if (!repository) return null;
    try {
      await repository.insert(
        newDeferredRow(sessionId, workerId, params, opts),
        MAX_DEFERRED_NOTIFICATIONS_PER_SESSION,
        CONVERSION_SENDER,
      );
    } catch (err) {
      logger.error({ sessionId, workerId, kind: params.kind, err }, 'Failed to store a deferred notification');
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to store the notification',
        reason: 'deferral-failed',
      };
    }
    logger.info(
      { sessionId, workerId, kind: params.kind, pausedAt: pausedAt ?? null, pausing: this.isPausing(sessionId) },
      'Deferred a notification for a paused session',
    );
    return { ok: true, deferred: 'paused' };
  }

  /** Remove the stored notifications of one source before the resume that would deliver them. */
  async discardDeferredNotifications(sessionId: string, sourceId: string): Promise<void> {
    const repository = this.deferredNotificationRepository;
    if (!repository) return;
    const rows = await repository.listBySession(sessionId);
    await repository.deleteByIds(rows.filter((row) => row.sourceId === sourceId).map((row) => row.id));
  }

  /**
   * Public form of the paused-target check for producers that look the target
   * session up before reaching the seam (`send_session_message`): the paused
   * session and its data path resolver, or `null` when it is not a deferral
   * target (deleted, orphaned, or live -- a live session is read in memory).
   */
  async resolvePausedMessageTarget(
    sessionId: string,
  ): Promise<{ session: Session; resolver: SessionDataPathResolver } | null> {
    if (this.sessions.has(sessionId)) return null;
    const persisted = await this.sessionRepository.findById(sessionId);
    if (!persisted || !isPausedRow(persisted)) return null;
    try {
      return {
        session: this.persistedToPublicSession(persisted),
        resolver: this.getPathResolverForPersistedSession(persisted),
      };
    } catch {
      return null;
    }
  }

  /**
   * Deliver what arrived while the session was paused: ONE
   * `internal-paused-digest` per notification-capable worker, oldest entry
   * first, plus a read-more file with the full list. Best effort -- a failed
   * delivery is logged and its rows stay deleted (this is not a retry queue).
   *
   * Order matters: every capable worker is first made ready (an agent PTY must
   * reach its first `idle`, or the write lands in a prompt that is not up), the
   * read-more file is written BEFORE any row is deleted, and the caller re-arms
   * timers and wakeups only after this resolves, so a timer that came due during
   * the pause fires after the digest.
   *
   * `pausedAt` is the persisted pause time the resume read before clearing it;
   * without one the digest reports the earliest entry's arrival instead.
   */
  async flushDeferredNotifications(sessionId: string, pausedAt?: string | null): Promise<void> {
    const live = this.sessions.get(sessionId);
    if (live) this.resumeFlushStarted.add(live);
    try {
      await this.flushDeferredNotificationsInner(sessionId, pausedAt);
    } finally {
      // The flush settled (or was abandoned): the outbox may deliver what arrived meanwhile. The flush
      // releases the hold itself before it delivers the digests, so the kick does not depend on the hold
      // still being there: what the outbox recorded while the hold was up is in no digest.
      if (live) this.releaseResumeHold(sessionId, live);
    }
  }

  private async flushDeferredNotificationsInner(sessionId: string, pausedAt?: string | null): Promise<void> {
    const prepared = this.conversionPrepare?.recipient(sessionId) ?? null;
    const flush = this.flushStoredNotifications(sessionId, pausedAt);
    if (prepared !== null) {
      this.remindInBackground(sessionId, prepared, async () => {
        await Promise.all([this.waitForWorkerReady(sessionId, prepared), flush]);
        // So that the Enter of a digest just typed cannot merge with the reminder:
        // the flush resolves at the digest's text, before that Enter.
        await Promise.all([...this.pendingEnters].filter((e) => e.workerId === prepared).map((e) => e.written));
        await Bun.sleep(this.submitSettleMs);
      });
    }
    return flush;
  }

  /**
   * A worker of the same type and agent is back (resume or restart): once
   * `ready` resolves, ask a prepare still open for it to be replied to again.
   * Dropped when the worker or its terminal was replaced meanwhile. Holds
   * nothing once it settles.
   */
  private remindInBackground(sessionId: string, workerId: string, ready: () => Promise<unknown>): void {
    const reminder = this.prepareReminder;
    if (!reminder || this.conversionPrepare?.recipient(sessionId) !== workerId) return;
    const worker = this.getWorker(sessionId, workerId);
    if (!worker) return;
    const pty = worker.type === 'agent' ? worker.pty : null;
    const remind = async () => {
      await ready();
      if (this.disposed) return;
      await reminder.remindReturnedWorker(sessionId, workerId, {
        isSame: () =>
          this.getWorker(sessionId, workerId) === worker &&
          (worker.type !== 'agent' || (worker.pty !== null && worker.pty === pty)),
        isHeld: () => this.conversionHolds?.storesNotifications(sessionId, workerId) ?? false,
      });
    };
    void remind().catch((err: unknown) => {
      logger.warn({ sessionId, workerId, err }, 'Could not remind a returned worker of the prepare request');
    });
  }

  /**
   * Run a change of one worker and, also when it throws, end the prepare entry
   * of a worker that was deleted or has another type or agent afterwards.
   */
  private async endingPrepareIfReplaced<T>(sessionId: string, workerId: string, change: () => Promise<T>): Promise<T> {
    const identity = () => {
      const worker = this.sessions.get(sessionId)?.workers.get(workerId);
      if (!worker) return null;
      const agent =
        worker.type === 'agent' ? worker.agentId : worker.type === 'embedded-agent' ? worker.embeddedAgentId : null;
      return JSON.stringify([worker.id, worker.type, agent]);
    };
    const before = identity();
    try {
      return await change();
    } finally {
      // A session no longer in memory was paused or deleted: not a change of the worker.
      if (this.sessions.has(sessionId) && identity() !== before) {
        this.conversionPrepare?.workerEnded(sessionId, workerId);
      }
    }
  }

  private async flushStoredNotifications(sessionId: string, pausedAt?: string | null): Promise<void> {
    const repository = this.deferredNotificationRepository;
    if (!repository) return;
    if (this.isPausing(sessionId)) return;
    const resumedAt = new Date().toISOString();

    const live = this.sessions.get(sessionId);
    if (!live) return;
    const capableWorkerIds = [...live.workers.values()]
      .filter((w) => canReceiveNotifications(this.workerManager.toPublicWorker(w)))
      .map((w) => w.id);

    // A converted session's Claude Code terminals are held from here, before the wait.
    const holds = this.conversionHolds;
    const held = holds?.mightGate(live)
      ? await holds.open(live, { pausedAt: pausedAt ?? null, resumedAt })
      : [];

    // Readiness gate, even with nothing stored: only a PTY agent has a prompt to wait for
    // (waitForWorkerReady resolves at once for every other type).
    await Promise.all(capableWorkerIds.map((id) => this.waitForWorkerReady(sessionId, id)));
    // A pause can begin while waiting: the rows stay for the next resume. A pause + resume
    // cycle replaces the in-memory session object; that resume owns its own flush, so this
    // stale one must not read or delete rows. The identity check is sound because the
    // sessions map has exactly three writers: createSession (inserts a new object), resume
    // (inserts a freshly built object) and the deletion rollback (puts back the SAME object);
    // pause deletes the entry and never re-inserts it, so identity changes on resume only. (A
    // completed pause also empties the map entry, which the identity check below treats as stale.)
    if (this.isPausing(sessionId) || this.sessions.get(sessionId) !== live) {
      for (const hold of held) holds?.end(hold);
      return;
    }

    // A held worker's rows are delivered, and deleted, by its hold only.
    await Promise.all(held.map((hold) => holds?.start(hold)));
    // The look takes time: a pause that began meanwhile must find the other workers' rows still stored.
    if (this.isPausing(sessionId) || this.sessions.get(sessionId) !== live) return;
    const heldWorkerIds = new Set(held.map((hold) => hold.workerId));
    // A row the outbox owns was recorded in this server run (also while the resume hold was up): the
    // outbox delivers it as itself, so it is no part of the paused-session digest.
    const stored = (await repository.listBySession(sessionId)).filter(
      (row) => !heldWorkerIds.has(row.workerId) && !this.notificationOutbox?.owns(row.id),
    );
    const rows = await this.discardRowsForIncapableWorkers(sessionId, live, stored);
    if (rows.length === 0) return;

    const entries: PausedDigestEntry[] = [];
    const idsByWorker = new Map<string, string[]>();
    for (const row of rows) {
      const ids = idsByWorker.get(row.workerId);
      if (ids) ids.push(row.id);
      else idsByWorker.set(row.workerId, [row.id]);
      const entry = toPausedDigestEntry(row);
      if (!entry) {
        logger.warn({ sessionId, rowId: row.id, workerId: row.workerId, kind: row.kind }, 'Skipping a corrupt deferred notification; deleting it');
        continue;
      }
      entries.push(entry);
    }

    const header = { pausedAt: pausedAt ?? rows[0].createdAt, resumedAt };
    let readMorePath: string;
    try {
      const resolver = this.getPathResolverForSession(live);
      readMorePath = path.join(resolver.getDeferredDir(), `${resumedAt}.md`);
      await writeDeferredReadMore(resolver, readMorePath, composeDeferredReadMore(entries, header));
    } catch (err) {
      logger.error({ sessionId, err }, 'Failed to write the deferred read-more file; keeping the rows for the next resume');
      return;
    }

    const workerOrder = [...new Set([...capableWorkerIds, ...idsByWorker.keys()])].filter((id) => idsByWorker.has(id));
    // The listed rows are in the digests (the read-more file is written): remove them all before the
    // outbox may drain, so none is delivered a second time on its own. A digest that is then refused
    // is recorded like any other notice and retried. A worker whose rows cannot be removed keeps them
    // and gets no digest (they would be delivered twice otherwise); the other workers go on.
    const digests = new Map<string, ReturnType<typeof composePausedDigest>>();
    for (const workerId of workerOrder) {
      const ids = idsByWorker.get(workerId) ?? [];
      try {
        await repository.deleteByIds(ids);
      } catch (err) {
        logger.warn({ sessionId, workerId, count: ids.length, err }, 'Could not remove a worker\'s stored notifications; it gets no digest and keeps them for the next resume');
        continue;
      }
      digests.set(
        workerId,
        composePausedDigest(entries.filter((e) => e.workerId === workerId), {
          ...header,
          path: readMorePath,
          maxEntries: 50,
          maxChars: 6000,
        }),
      );
    }
    if (this.resumeHolds.get(sessionId) === live) this.resumeHolds.delete(sessionId);
    for (const workerId of workerOrder) {
      const digest = digests.get(workerId);
      if (!digest) continue;
      try {
        const result = await this.deliverWorkerNotification(sessionId, workerId, digest, { sourceId: readMorePath });
        if (!result.ok) {
          logger.warn({ sessionId, workerId, reason: result.reason, error: result.error }, 'Failed to deliver the paused-session digest');
        }
      } catch (err) {
        logger.warn({ sessionId, workerId, err }, 'Failed to deliver the paused-session digest');
      }
    }
    logger.info({ sessionId, count: rows.length, path: readMorePath }, 'Flushed deferred notifications');
  }

  /**
   * Delete the stored rows of workers that are in the session but may not receive notifications, and
   * return the others. A row whose worker is no longer in the session is returned unchanged.
   */
  private async discardRowsForIncapableWorkers(
    sessionId: string,
    live: InternalSession,
    rows: DeferredWorkerNotificationRecord[],
  ): Promise<DeferredWorkerNotificationRecord[]> {
    const incapableIds = new Set(
      [...live.workers.values()]
        .filter((w) => !canReceiveNotifications(this.workerManager.toPublicWorker(w)))
        .map((w) => w.id),
    );
    const discarded = rows.filter((row) => incapableIds.has(row.workerId));
    if (discarded.length === 0) return rows;
    const context = { sessionId, count: discarded.length, workerIds: [...new Set(discarded.map((row) => row.workerId))] };
    try {
      await this.deferredNotificationRepository?.deleteByIds(discarded.map((row) => row.id));
      logger.info(context, 'Discarded stored notifications of workers that cannot receive them');
    } catch (err) {
      logger.warn({ ...context, err }, 'Could not delete stored notifications of workers that cannot receive them');
    }
    return rows.filter((row) => !incapableIds.has(row.workerId));
  }

  /** Forward a cancel command to an embedded-agent worker's loop. */
  cancelEmbeddedAgentTurn(sessionId: string, workerId: string): boolean {
    return this.embeddedAgentWorkerService.cancel(sessionId, workerId);
  }

  /**
   * Compaction: set an embedded-agent worker's auto-compaction toggle.
   *
   * The durable write comes first and is what the return value reports on; a
   * live subprocess is told afterwards as a best-effort convenience so the
   * change applies without waiting for reactivation. A worker with no running
   * subprocess is a completely ordinary case (the toggle is meaningful before
   * activation and after a server restart), so failing to reach one is not an
   * error.
   *
   * Returns `null` when the session or worker does not exist, or the worker
   * is not an embedded-agent worker; otherwise the updated public worker.
   */
  async setEmbeddedAgentAutoCompaction(
    sessionId: string,
    workerId: string,
    enabled: boolean,
  ): Promise<Worker | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const worker = session.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') return null;

    worker.autoCompaction = enabled;
    await this.persistSession(session);
    this.embeddedAgentWorkerService.forwardAutoCompaction(workerId, enabled);
    this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

    return this.workerManager.toPublicWorker(worker);
  }

  /**
   * Rename a worker (the label shown on its tab). Works for every worker type.
   *
   * Same write path shape as `setEmbeddedAgentAutoCompaction`: durable write
   * first, broadcast last. The caller is expected to pass an already
   * validated name (the route trims and bounds it). Returns `null` when the
   * session or worker does not exist; nothing is persisted or broadcast then.
   */
  async renameWorker(sessionId: string, workerId: string, name: string): Promise<Worker | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const worker = session.workers.get(workerId);
    if (!worker) return null;

    worker.name = name;
    await this.persistSession(session);
    this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

    return this.workerManager.toPublicWorker(worker);
  }

  /**
   * agent-surface.md Phase 3: set an embedded-agent worker's model /
   * reasoning-effort / context-window override mid-run.
   *
   * Deliberately the SAME write path shape as
   * `setEmbeddedAgentAutoCompaction` above -- durable write first, live
   * subprocess told afterwards, broadcast last -- because it is the same
   * kind of write: durable per-worker configuration, not a per-turn signal.
   *
   * PATCH semantics per field (agent-surface.md Ruling 3): an ABSENT key
   * leaves that override exactly as it is; `null` CLEARS it, so the worker
   * goes back to live-reading the definition's own default. Clearing `model`
   * also clears `contextWindowTokens` BY CONSTRUCTION (Ruling 4's
   * server-side half: the window is a property OF the model override, so
   * there is nothing for the caller to decide and nothing to ask them for).
   *
   * What is forwarded to the subprocess is the RESOLVED EFFECTIVE TRIPLE,
   * never this patch: a patch that clears the model forwards the
   * DEFINITION's model, which the patch itself does not contain.
   *
   * Throws `ValidationError` (a 400 at the route and a classified error at
   * the MCP tool) when the values fail the shared validator. Returns `null`
   * when the session or worker does not exist, or the worker is not an
   * embedded-agent worker; otherwise the updated public worker.
   */
  async setEmbeddedAgentParameters(
    sessionId: string,
    workerId: string,
    patch: EmbeddedAgentParameterOverridePatchInput,
  ): Promise<Worker | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const worker = session.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') return null;

    const definition = this.embeddedAgentDefinitions.getEmbeddedAgent(worker.embeddedAgentId);
    if (!definition) {
      throw new ValidationError(
        `Embedded agent definition not found: ${worker.embeddedAgentId}`,
      );
    }

    // Shared validator (one writer, three callers). Returns the NORMALISED
    // (trimmed) values, which are what gets persisted -- callers do not
    // re-trim.
    const normalized = validateEmbeddedAgentParameterOverride(
      definition,
      patch,
      EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES[definition.engine],
    );

    if (normalized.model !== undefined) {
      worker.model = normalized.model;
      if (normalized.model === null) {
        // Ruling 4, server-side half. The validator already rejects a window
        // sent ALONGSIDE a model clear, so this is the only way the window
        // can be cleared implicitly -- and it must be, or a stale window
        // would survive against a model the worker is no longer overriding.
        worker.contextWindowTokens = null;
      }
    }
    if (normalized.reasoningEffort !== undefined) {
      worker.reasoningEffort = normalized.reasoningEffort;
    }
    if (normalized.contextWindowTokens !== undefined) {
      worker.contextWindowTokens = normalized.contextWindowTokens;
    }

    // Persist BEFORE applying. The durable row is the truth in both paths
    // (a live subprocess reads the command; a dormant one reads the row at
    // its next activation), so a crash between the two must never leave a
    // subprocess running values that were never written down.
    await this.persistSession(session);

    this.embeddedAgentWorkerService.applyModelParams(workerId, {
      ...resolveEffectiveModelParams(definition, worker),
      // `undefined` (Ruling 4's "indeterminate": a model override with no
      // declared window) and `null` are the same instruction on the wire --
      // there is no window in effect -- and the command declares the field
      // as nullable-but-required, so the collapse happens here.
      contextWindowTokens: resolveEffectiveContextWindow(definition, worker) ?? null,
    });
    this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

    return this.workerManager.toPublicWorker(worker);
  }

  /**
   * Set a terminal agent worker's model / reasoning-effort override. Stored on
   * the worker and used from its next spawn; the running PTY is not killed,
   * respawned or written to.
   *
   * PATCH semantics per field as in `setEmbeddedAgentParameters`: absent keeps,
   * `null` (or an empty / whitespace-only string) clears.
   *
   * Runs under the session's lifecycle lock: a conversion's rollback writes its
   * snapshot of the worker rows back, which would undo a change made meanwhile.
   *
   * Returns `null` when the session or worker does not exist, or the worker is
   * not a terminal agent worker. Throws `SessionConversionConflictError` when
   * the lock is held and `ValidationError` for refused values.
   */
  async setTerminalAgentParameters(
    sessionId: string,
    workerId: string,
    patch: TerminalAgentParameterPatch,
  ): Promise<Worker | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const worker = session.workers.get(workerId);
    if (!worker || worker.type !== 'agent') return null;

    if (!this.acquireSessionLifecycleLock(sessionId, 'parameters')) {
      throw new SessionConversionConflictError(sessionId, 'a resume, conversion or deletion is in progress');
    }
    try {
      // Pause does not take the lock above, and saves the session itself.
      if (this.isPausing(sessionId)) {
        throw new SessionPausingError(sessionId);
      }
      const normalized = normalizeTerminalAgentParameterPatch(patch);
      const agent = validateTerminalAgentParameters(normalized, {
        agentId: worker.agentId,
        getAgent: (id) => this.agentDefinitions.getAgent(id),
        getCapabilities: getAgentParameterCapabilities,
      });
      if (agent) assertContinueTemplateCarriesParameters(agent, normalized);

      const previous = { model: worker.model, reasoningEffort: worker.reasoningEffort };
      if (normalized.model !== undefined) worker.model = normalized.model;
      if (normalized.reasoningEffort !== undefined) worker.reasoningEffort = normalized.reasoningEffort;

      try {
        await this.persistSession(session);
      } catch (error) {
        await this.rollBackTerminalAgentParameters(sessionId, worker, previous);
        throw error;
      }
      this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

      return this.workerManager.toPublicWorker(worker);
    } finally {
      this.releaseSessionLifecycleLock(sessionId);
    }
  }

  /**
   * Undo a parameter write whose save failed, so the refused values reach
   * neither a spawn nor the stored row, and publish what is now current.
   */
  private async rollBackTerminalAgentParameters(
    sessionId: string,
    written: InternalAgentWorker,
    previous: Pick<InternalAgentWorker, 'model' | 'reasoningEffort'>,
  ): Promise<void> {
    Object.assign(written, previous);
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // A same-agent restart during the save copied the refused values onto a
    // new object. A restart to another agent reset them, and stays reset.
    const occupant = session.workers.get(written.id);
    if (occupant?.type === 'agent' && occupant.agentId === written.agentId) {
      Object.assign(occupant, previous);
    }
    this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

    // That restart, or any other save meanwhile, may have stored the refused
    // values. Not during a pause, which saves the session itself.
    if (this.isPausing(sessionId)) return;
    try {
      await this.persistSession(session);
    } catch (err) {
      logger.warn({ sessionId, workerId: written.id, err }, 'Failed to save the restored agent parameters');
    }
  }

  /**
   * epic #1636 Phase 5 PR-2 (docs/design/embedded-agent-sdk-engine.md §4.5's
   * "the approval record"): record one or more MCP-server permission
   * decisions for a `claude-sdk` embedded-agent worker's scope (a worktree
   * session's repository, or a quick session's realpath'd `locationPath`),
   * durably (`mcp_server_permissions` /
   * `mcp_server_path_permissions`, selected via `resolveMcpPermissionScope`)
   * and reflected immediately on the in-memory worker's `mcpServers`
   * reading -- so a DORMANT worker's response shows the decision without
   * waiting for a subprocess event.
   *
   * Live-apply: implemented via `EmbeddedAgentWorkerService.applyMcpServerPermissions`
   * -- the SAME `setEmbeddedAgentParameters` -> `applyModelParams` precedent
   * this class already follows for model/effort changes. Architect ruling
   * (B), 2026-09-21, is what makes this possible: the `set-mcp-servers` wire
   * command carries ONLY (name, hash) pairs, never a server config, so this
   * service never needs to reconstruct one -- the subprocess resolves each
   * pair against its own discovery. The full currently-allowed set (not a
   * delta) is composed by `listAllowedProjectMcpServerPairs`, the SAME
   * composition `EmbeddedAgentWorkerService.activate`'s own `init` uses, so
   * the two can never drift on what "currently allowed" means. Persisted
   * BEFORE the live-apply attempt, same ordering rationale as
   * `setEmbeddedAgentParameters`: a crash between the two must never leave a
   * subprocess running values that were never written down. A dormant
   * worker's decision still applies at its next activation regardless of
   * the live-apply outcome, mirroring `applyModelParams`'s own "not live,
   * never not saved" contract.
   *
   * Callers are responsible for validating each `(name, hash)` pair against
   * the worker's currently-discovered `mcpServers` set BEFORE calling this
   * (404/409 classification) -- this method performs the write
   * unconditionally for whatever pairs it is given.
   *
   * This route ALWAYS responds HTTP 200 with the updated worker, regardless
   * of the live-apply outcome -- the durable decision is the truth the
   * response reflects. `applyMcpServerPermissions`'s return value is
   * deliberately not branched on here: a live
   * write failure is not swallowed, it is made OBSERVABLE by that method
   * itself, which appends a synthetic `applied: false, reason:
   * 'delivery-failed'` event into the worker's own stream when its stdin
   * write throws -- see that method's own doc comment. There is nothing
   * left for this layer to decide from the return value; a future caller
   * that needs it (metrics, a different response shape) can start reading
   * it without changing this method's own contract.
   *
   * Returns `null` when the session does not exist, the worker does not
   * exist, or the worker is not an embedded-agent worker.
   */
  async setMcpServerPermissions(
    sessionId: string,
    workerId: string,
    decisions: Array<{ name: string; hash: string; decision: 'allow' | 'deny' }>,
    decidedBy: string,
  ): Promise<Worker | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const worker = session.workers.get(workerId);
    if (!worker || worker.type !== 'embedded-agent') return null;

    const scope = await resolveMcpPermissionScope(session);

    for (const d of decisions) {
      await this.mcpServerPermissionRepository.upsert({
        scope,
        serverName: d.name,
        configHash: d.hash,
        decision: d.decision,
        decidedBy,
      });
    }

    if (worker.mcpServers) {
      const decisionByKey = new Map(decisions.map((d) => [`${d.name}\u0000${d.hash}`, d.decision]));
      worker.mcpServers = worker.mcpServers.map((entry) => {
        const key = entry.hash !== undefined ? `${entry.name}\u0000${entry.hash}` : undefined;
        const decision = key !== undefined ? decisionByKey.get(key) : undefined;
        if (decision === undefined) return entry;
        return { ...entry, decision: decision === 'allow' ? ('allowed' as const) : ('denied' as const) };
      });
    }

    await this.persistSession(session);

    const allowedProjectMcpServers = await listAllowedProjectMcpServerPairs(
      this.mcpServerPermissionRepository,
      scope,
    );
    this.embeddedAgentWorkerService.applyMcpServerPermissions(workerId, allowedProjectMcpServers);

    this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(session));

    return this.workerManager.toPublicWorker(worker);
  }

  /** See {@link EmbeddedAgentWorkerService.isServing}. */
  isEmbeddedWorkerServing(sessionId: string, workerId: string): boolean {
    return this.embeddedAgentWorkerService.isServing(sessionId, workerId);
  }

  /** Gracefully deactivate an embedded-agent worker's loop subprocess. */
  async deactivateEmbeddedAgentWorker(sessionId: string, workerId: string): Promise<void> {
    return this.embeddedAgentWorkerService.deactivate(sessionId, workerId);
  }

  /**
   * Set callbacks for session lifecycle events (for dashboard broadcast)
   */
  setSessionLifecycleCallbacks(callbacks: SessionLifecycleCallbacks): void {
    this.sessionLifecycleCallbacks = callbacks;
  }

  /**
   * Set callbacks for WebSocket operations.
   * Must be called after WebSocket routes are set up.
   */
  setWebSocketCallbacks(callbacks: WebSocketCallbacks): void {
    this.webSocketCallbacks = callbacks;
  }

  /**
   * Set a callback to clean up timers when a session is deleted.
   * Wired in app-context to connect SessionManager with TimerManager
   * without creating a direct dependency.
   */
  setTimerCleanupCallback(callback: (sessionId: string) => void): void {
    this.timerCleanupCallback = callback;
  }

  /**
   * Set a callback to remove a session's persisted timer rows when a session
   * that is not in memory is deleted.
   */
  setPersistedTimerCleanupCallback(callback: (sessionId: string) => Promise<void>): void {
    this.persistedTimerCleanupCallback = callback;
  }

  /**
   * Register a named participant that suspends / resumes its per-session
   * scheduled work around a session pause. Wired in app-context. Participants
   * run in registration order; registering the same name twice throws.
   */
  registerPauseParticipant(name: string, participant: PauseParticipant): void {
    if (this.pauseParticipants.has(name)) {
      throw new Error(`Pause participant already registered: ${name}`);
    }
    this.pauseParticipants.set(name, participant);
  }

  /** Names of registered pause participants, in registration order. */
  listPauseParticipants(): string[] {
    return [...this.pauseParticipants.keys()];
  }

  /**
   * Set a callback to clean up conditional wakeups when a session is deleted.
   * Wired in app-context to connect SessionManager with ConditionalWakeupManager
   * without creating a direct dependency.
   */
  setConditionalWakeupCleanupCallback(callback: (sessionId: string) => Promise<void>): void {
    this.conditionalWakeupCleanupCallback = callback;
  }

  /**
   * Set a callback to clean up interactive processes when a session is deleted.
   * Wired in app-context to connect SessionManager with InteractiveProcessManager
   * without creating a direct dependency.
   */
  setProcessCleanupCallback(callback: (sessionId: string) => void): void {
    this.processCleanupCallback = callback;
  }

  /**
   * Set callbacks for branch watcher lifecycle.
   * Wired in app-context to connect SessionManager with BranchWatcherService
   * without creating a direct dependency.
   *
   * Backfills watchers for any worktree sessions that were already restored
   * by initialize() before this setter was called.
   */
  async setBranchWatcherCallbacks(callbacks: {
    startWatching: (sessionId: string, locationPath: string, currentBranch: string) => Promise<void>;
    stopWatching: (sessionId: string) => void;
  }): Promise<void> {
    this.branchWatcherCallbacks = callbacks;

    // Backfill watchers for already-live worktree sessions (auto-resumed during initialize)
    for (const [sessionId, session] of this.sessions) {
      if (session.type === 'worktree') {
        await callbacks.startWatching(sessionId, session.locationPath, session.worktreeId);
      }
    }
  }

  // ========== Session Lifecycle ==========

  /** Not awaited: a settings check never fails or delays a create or a resume. */
  private checkSandboxSettingsInBackground(session: InternalSession): void {
    this.sandboxSettingsCheck?.checkInBackground('other', async () => ({
      subject: sessionSettingsSubject(session, await resolveSpawnUsername(session.createdBy, this.userRepository)),
      projectPath: session.locationPath,
    }));
  }

  async createSession(request: CreateSessionRequest, context?: SessionCreationContext): Promise<Session> {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    // model/reasoningEffort/contextWindowTokens validation against the
    // resolved worker kind's actual capability lives at the single choke
    // point, WorkerLifecycleManager.createWorker (agent-surface.md Ruling
    // 1/4) -- not here. Do not reintroduce a pre-flight blanket reject in
    // this method; see that method's own doc comment for the rationale.

    // Resolve scope+slug BEFORE inserting any DB row. Worktree sessions that
    // reference an unknown repository must fail fast (see design §6).
    const registerSession = (
      dataScope: 'quick' | 'repository',
      dataScopeSlug: string | null,
    ): InternalSession => {
      const baseSession = {
        id,
        locationPath: request.locationPath,
        status: 'active' as const,
        createdAt,
        workers: new Map<string, InternalWorker>(),
        initialPrompt: request.initialPrompt,
        title: request.title,
        parentSessionId: request.parentSessionId,
        parentWorkerId: request.parentWorkerId,
        createdBy: context?.createdBy,
        initiatedBy: context?.initiatedBy,
        templateVars: request.templateVars ?? context?.templateVars,
        dataScope,
        dataScopeSlug,
        recoveryState: 'healthy' as const,
        // In-memory carry of the SSH_AUTH_SOCK fallback for delegated
        // worktree sessions. Read at PTY activation/revive time by
        // WorkerLifecycleManager.
        sshAuthSockFallback: context?.sshAuthSockFallback,
      };

      const internalSession: InternalSession = request.type === 'worktree'
        ? {
            ...baseSession,
            type: 'worktree',
            repositoryId: request.repositoryId,
            worktreeId: request.worktreeId,
          }
        : {
            ...baseSession,
            type: 'quick',
          };

      this.sessions.set(id, internalSession);
      return internalSession;
    };

    let internalSession: InternalSession;
    if (request.type === 'worktree') {
      // Slug lookup and making the session visible to the unregister in-use
      // check happen under the repository's lock, so a concurrent
      // `unregisterRepository` either ran first (the row is gone and this
      // throws `RepositoryNotFoundError`) or sees this session. Everything
      // after it (worker creation, `git worktree add` upstream) stays
      // outside the lock. Resume cannot race: a paused worktree session is a
      // persisted row, which the in-use check already reads.
      internalSession = await this.repositoryLookup.withRegisteredRepository(request.repositoryId, async () => {
        const slug = await this.repositoryLookup.getRepositorySlug(request.repositoryId);
        if (!slug) {
          throw new RepositoryNotFoundError(request.repositoryId);
        }
        // Validate slug early with the dedicated pure validator -- no filesystem
        // coupling and no throw-for-side-effect anti-pattern.
        if (!isValidSlug(slug)) {
          throw new InvalidSessionDataScopeError(
            `session slug ${JSON.stringify(slug)} does not match allowed pattern`
          );
        }
        // A bare source repository has no working tree: a session located at
        // the repository path itself would have nothing to run in. The path
        // comparison runs first so a request for any other location (the
        // common case) never pays for a git call.
        const repoInfo = this.repositoryEnvLookup.getRepositoryInfo(request.repositoryId);
        if (
          repoInfo !== undefined &&
          (await canonicalPath(request.locationPath)) === (await canonicalPath(repoInfo.path)) &&
          (await resolveGitDir(repoInfo.path))?.bare
        ) {
          throw new ValidationError(BARE_SOURCE_REPOSITORY_MESSAGE);
        }
        return registerSession('repository', slug);
      });
    } else {
      // The repository-session branch above compares against the registered
      // path; a quick session has no repository to compare with, so the
      // directory itself is asked whether it is a bare repository's root.
      if (await isBareRepositoryRoot(request.locationPath)) {
        throw new ValidationError(BARE_SOURCE_REPOSITORY_MESSAGE);
      }
      internalSession = registerSession('quick', null);
    }

    // Create initial workers in parallel
    // Note: Each createWorker calls persistSession internally
    // The initial worker can be an embedded agent instead of a terminal
    // agent. Mutually exclusive with `agentId` (enforced by the request
    // schema).
    const initialWorkerParams: CreateWorkerParams = request.embeddedAgentId
      ? {
          type: 'embedded-agent',
          embeddedAgentId: request.embeddedAgentId,
          model: request.model,
          reasoningEffort: request.reasoningEffort,
          contextWindowTokens: request.contextWindowTokens,
        }
      : {
          type: 'agent',
          agentId: request.agentId ?? CLAUDE_CODE_AGENT_ID,
          model: request.model,
          reasoningEffort: request.reasoningEffort,
          // Not a terminal-agent concept (agent-surface.md Ruling 4) --
          // forwarded (rather than dropped) so createWorker's kind-level
          // check can reject it loudly instead of it silently vanishing.
          contextWindowTokens: request.contextWindowTokens,
        };

    // Create the two initial workers SEQUENTIALLY, not in parallel: the
    // initial worker's createWorker call (construction + activation +
    // persist) is awaited to full completion before the git-diff worker's
    // createWorker call is even started. This is what keeps the race safe --
    // each worker's own createWorker epilogue does its own persistSession +
    // onSessionUpdated broadcast (toPublicSession(session)), which reaches
    // every connected /ws/app client, including clients other than the one
    // that made this request. With two createWorker calls in flight at once,
    // a sibling's broadcast could expose a worker whose own activation
    // (PTY spawn, embedded-agent subprocess spawn) is still in progress,
    // and a client could then attach to it via /ws/session/:id/worker/:id,
    // racing WorkerLifecycleManager.restoreWorker into activating the SAME
    // worker a second time concurrently (double PTY spawn, double MCP token
    // mint). Running the two calls sequentially means there is never a
    // second createWorker call in flight while the first is still
    // activating, so no sibling broadcast can ever observe a half-activated
    // worker. Ordering session.workers by creation-request order is a side
    // effect of this, not the reason for it.
    try {
      await this.createWorker(
        id,
        initialWorkerParams,
        request.continueConversation ? 'continue' : 'fresh',
        request.initialPrompt,
        request.templateVars ?? context?.templateVars,
      );
      await this.createWorker(id, {
        type: 'git-diff',
        name: 'Diff',
      });
    } catch (err) {
      logger.warn(
        { sessionId: id, err },
        'Initial worker creation failed; rolling back session',
      );
      await this.deleteSession(id).catch((cleanupErr) => {
        logger.error(
          { sessionId: id, err: cleanupErr },
          'Failed to roll back session after initial worker creation failure',
        );
      });
      throw err;
    }

    logger.info({ sessionId: id, type: internalSession.type }, 'Session created');
    this.checkSandboxSettingsInBackground(internalSession);

    // Start branch watcher for worktree sessions
    if (internalSession.type === 'worktree') {
      await this.branchWatcherCallbacks?.startWatching(id, internalSession.locationPath, internalSession.worktreeId);
    }

    // Prime username cache so toPublicSession can populate createdByUsername
    // from the warm cache before the response is returned.
    await this.primeUsernameCache(internalSession.createdBy);

    const publicSession = this.toPublicSession(internalSession);
    this.sessionLifecycleCallbacks?.onSessionCreated?.(publicSession);

    return publicSession;
  }

  getSession(id: string): Session | undefined {
    const session = this.sessions.get(id);
    return session ? this.toPublicSession(session) : undefined;
  }

  /**
   * @internal Exported for testing. Sets `initialPromptDelivered` directly on
   * the LIVE internal session, bypassing the real PTY login-shell-ready
   * sentinel that flips this flag in production. `getSession()` /
   * `getAllSessions()` both return a fresh `toPublicSession()` projection
   * decoupled from the live internal session, so integration tests that need
   * to simulate "prompt already delivered by a prior PTY activation" (a
   * precondition a test harness's real PTY provider cannot reliably trigger
   * inside a test process) have no other way to set up that precondition on
   * the object production code actually reads. Do not call from production
   * code; this exists solely as a narrow test seam for that one flag.
   */
  setInitialPromptDeliveredForTest(sessionId: string, delivered: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    session.initialPromptDelivered = delivered;
  }

  async getSessionMetadata(id: string): Promise<PersistedSession | null> {
    return this.sessionRepository.findById(id);
  }

  /**
   * Get a persisted session as a public Session type.
   * Used for inactive/paused sessions that aren't in memory.
   */
  async getPersistedSession(id: string): Promise<Session | null> {
    const persisted = await this.sessionRepository.findById(id);
    if (!persisted) return null;
    // Prime username cache for the persisted createdBy so the public
    // response carries createdByUsername.
    await this.primeUsernameCache(persisted.createdBy);
    return this.persistedToPublicSession(persisted);
  }

  /**
   * Broadcast `session-paused` for a session that is paused as it is persisted NOW
   * (e.g. after a failed ownership conversion left it paused under another owner),
   * through the same lifecycle callback an ordinary pause uses. No-op when the
   * session is not persisted or is live in memory.
   */
  async publishPersistedSessionAsPaused(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return;
    const persisted = await this.getPersistedSession(sessionId);
    if (!persisted) return;
    // The lookup awaited: the session may have been resumed meanwhile. No await below.
    if (this.sessions.has(sessionId)) return;
    this.sessionLifecycleCallbacks?.onSessionPaused?.(persisted as PausedSession);
  }

  /**
   * Wire the in-memory prepare step before a conversion: `read` fills each
   * session's `prepareForConversion`, `forget` drops it once the session is deleted.
   */
  setConversionPrepare(prepare: ConversionPrepareSource): void {
    this.conversionPrepare = prepare;
  }

  /** Who sends the reminder when a prepared worker comes back; set once the prepare service exists. */
  setPrepareReminder(reminder: PrepareReminder): void {
    this.prepareReminder = reminder;
  }

  /** Send the session, running or paused, as it is now, to every client. */
  async broadcastSession(sessionId: string): Promise<void> {
    const live = this.sessions.get(sessionId);
    if (live) {
      this.sessionLifecycleCallbacks?.onSessionUpdated?.(this.toPublicSession(live));
      return;
    }
    await this.publishPersistedSessionAsPaused(sessionId);
  }

  /**
   * Kill all workers in a session without deleting the session itself.
   * Used to release directory handles (e.g., cwd) before worktree deletion
   * while keeping the session recoverable if deletion fails.
   */
  async killSessionWorkers(id: string): Promise<void> {
    return this.sessionDeletionService.killSessionWorkers(id);
  }

  /**
   * Delete a session. Holds the lifecycle lock as a deletion for the whole run.
   * @throws SessionLifecycleBusyError while a resume or a conversion holds it
   * @throws SessionPausingError while a pause is in flight
   */
  async deleteSession(id: string): Promise<boolean> {
    return this.withDeletionLock(id, () => this.deleteSessionAsDeletionLockHolder(id));
  }

  /** {@link deleteSession} once the deletion lock is held. */
  private async deleteSessionAsDeletionLockHolder(id: string): Promise<boolean> {
    // Any run in flight (a force is a superset of a delete) already covers this request: join it.
    const inFlight = this.deleting.get(id);
    if (inFlight) return inFlight.promise;
    return this.runDeletion(id, 'delete', () => this.sessionDeletionService.deleteSession(id));
  }

  /**
   * Acquire the lifecycle lock as a deletion, for a caller that must refuse
   * before it touches anything the session depends on. Pair every true with one
   * release. Two refusals with two meanings: false means another lifecycle
   * operation holds the lock; a throw means a pause is in flight.
   * @throws SessionPausingError while a pause is in flight
   */
  acquireSessionDeletionLock(sessionId: string): boolean {
    if (this.isPausing(sessionId)) throw new SessionPausingError(sessionId);
    return this.sessionPauseResumeService.acquireDeletionLock(sessionId);
  }

  /** Release one hold taken by {@link acquireSessionDeletionLock}. */
  releaseSessionDeletionLock(sessionId: string): void {
    this.sessionPauseResumeService.releaseDeletionLock(sessionId);
  }

  private async withDeletionLock(id: string, run: () => Promise<boolean>): Promise<boolean> {
    // No await before this: the lock is held from the caller's own tick.
    if (!this.acquireSessionDeletionLock(id)) throw new SessionLifecycleBusyError(id);
    try {
      return await run();
    } finally {
      this.releaseSessionDeletionLock(id);
    }
  }

  /** True while a deletion for the session is in flight (see {@link deleting}). */
  isDeleting(id: string): boolean {
    return this.deleting.has(id);
  }

  /**
   * Installs the deletion marker for the duration of `run`. The entry is set synchronously before the service's
   * first statement (so it precedes the deletion's socket notification) and removed once `run` settles, so a
   * failed delete that restores the session accepts sockets again. A force that replaces a delete installs its
   * own entry before awaiting the delete (`after`), so the marker never drops in between.
   */
  private runDeletion(
    id: string,
    kind: DeletionInFlight['kind'],
    run: () => Promise<boolean>,
    after?: Promise<boolean>,
  ): Promise<boolean> {
    const entry: DeletionInFlight = { kind, promise: Promise.resolve(false) };
    this.deleting.set(id, entry);
    entry.promise = (async () => {
      try {
        if (after) {
          try {
            await after;
          } catch (err) {
            logger.debug({ sessionId: id, err }, 'Delete run replaced by a force failed; running the force');
          }
        }
        const deleted = await run();
        if (deleted) {
          this.conversionPrepare?.forget(id);
          this.conversionHolds?.forgetSession(id);
          // The row is gone (its notices went with it through the foreign keys): nothing is left to deliver.
          this.notificationOutbox?.clearSession(id);
          for (const listener of this.sessionDeletedListeners) listener(id);
        }
        return deleted;
      } finally {
        // Only the call that installed the entry may remove it: an earlier call's settle must not drop a replacement.
        if (this.deleting.get(id) === entry) {
          this.deleting.delete(id);
          // A deletion that failed restored the session: what the outbox recorded meanwhile, and could not
          // deliver while the deletion was in flight, is its to deliver again. A force that replaced this entry
          // does the same when it settles.
          const live = this.sessions.get(id);
          if (live) this.notificationOutbox?.kickSession(id, [...live.workers.keys()]);
        }
      }
    })();
    return entry.promise;
  }

  getAllSessions(): Session[] {
    return Array.from(this.sessions.values()).map((s) => this.toPublicSession(s));
  }

  /**
   * Get all paused sessions from persistence.
   * Paused sessions are not in memory but exist in the database with serverPid = null.
   * Used to include paused sessions in sessions-sync WebSocket messages.
   *
   * @returns Array of paused sessions converted to public Session format
   */
  async getAllPausedSessions(): Promise<Session[]> {
    // Get paused sessions from database (those with serverPid = null)
    const pausedPersisted = await this.sessionRepository.findPaused();

    // Filter out any that are actually active in memory (shouldn't happen, but be safe)
    const trulyPaused = pausedPersisted.filter((p) => !this.sessions.has(p.id));

    // Prime username cache for all paused createdBy values so the public
    // responses carry createdByUsername. A failure here (e.g. a user lookup
    // error) must not drop sessions: they are still returned, just without
    // createdByUsername.
    if (this.usernameLookup instanceof UsernameLookupService) {
      try {
        await this.usernameLookup.primeMany(trulyPaused.map((p) => p.createdBy));
      } catch (err) {
        logger.warn({ err }, 'Failed to prime usernames for paused sessions; continuing without them');
      }
    }

    // PRIMARY protection against a malformed persisted row (e.g. a worker of
    // an unknown type): isolate each row here, at the method level. This
    // method has three callers -- the /ws/app initial sync,
    // resolveWorktreeOwnerUsername and inbound routing -- and one malformed
    // row must not blank the paused list for every connecting client. Do not
    // remove this as redundant with the catch in resolve-targets, which is
    // only a defence-in-depth net for the whole provider failing.
    return trulyPaused.flatMap((p) => {
      try {
        return [this.persistedToPublicSession(p)];
      } catch (err) {
        logger.warn({ sessionId: p.id, err }, 'Skipping malformed paused session');
        return [];
      }
    });
  }

  private persistedToPublicSession(p: PersistedSession): Session {
    return this.sessionConverterService.persistedToPublicSession(p);
  }

  /**
   * Resolve the OS username that should run git operations against a
   * worktree at `locationPath`: the owning session's account, or `null`
   * when no session (live or paused) owns this path or the owning session
   * has no resolvable account (`createdBy` missing or matching no user).
   *
   * Checks live (in-memory) sessions first, then falls back to paused
   * sessions, which are persisted in the database but removed from the
   * in-memory `this.sessions` map (see {@link getAllPausedSessions}'s own
   * comment for why) -- without this fallback, a route resolving the
   * worktree owner's identity would silently fall back to the requester
   * for any PAUSED shared worktree, reintroducing the same
   * dubious-ownership class of bug fixed for live sessions.
   *
   * Single source of this lookup so callers (the pull and delete routes)
   * never duplicate the live-then-paused
   * resolution order.
   */
  async resolveWorktreeOwnerUsername(locationPath: string): Promise<string | null> {
    const liveSession = this.getAllSessions().find(
      (s) => s.type === 'worktree' && s.locationPath === locationPath,
    );
    if (liveSession) {
      return resolveRequestUsername(liveSession.createdBy, this.userRepository, {
        toolName: 'resolveWorktreeOwnerUsername',
        sessionId: liveSession.id,
      });
    }
    const pausedSession = (await this.getAllPausedSessions()).find(
      (s) => s.type === 'worktree' && s.locationPath === locationPath,
    );
    if (pausedSession) {
      return resolveRequestUsername(pausedSession.createdBy, this.userRepository, {
        toolName: 'resolveWorktreeOwnerUsername',
        sessionId: pausedSession.id,
      });
    }
    return null;
  }

  /**
   * Pause a session: kill all PTY workers, remove from memory, preserve persistence.
   * Delegates to SessionPauseResumeService.
   * @throws SessionDeletingError while a deletion is in flight or holds the lifecycle lock
   */
  async pauseSession(
    id: string,
    origin: PauseOrigin,
    callerSessionId?: string,
    options?: PauseOptions,
  ): Promise<PauseSessionOutcome> {
    // A second pause joins the one in flight: same outcome, no second hook run. Whose pause it is follows
    // PAUSE_ORIGIN_RANK, and is written before the outcome is given to anyone.
    const inFlight = this.pausing.get(id);
    if (inFlight) {
      if (PAUSE_ORIGIN_RANK[origin] > PAUSE_ORIGIN_RANK[inFlight.origin]) inFlight.origin = origin;
      return inFlight.outcome;
    }

    // The lock covers a worktree removal, during which `deleting` is still empty.
    if (this.isDeleting(id) || this.sessionPauseResumeService.peekLifecycleLockHolder(id) === 'deletion') {
      throw new SessionDeletingError(id);
    }

    // Registered before the service runs, so the guard covers everything the
    // service does, from the question to each agent to the kills.
    let resolveOutcome!: (outcome: PauseSessionOutcome) => void;
    let rejectOutcome!: (reason: unknown) => void;
    const joinable = new Promise<PauseSessionOutcome>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    // The first caller sees the failure through its own promise; this keeps an
    // unjoined rejection from surfacing as an unhandled one.
    joinable.catch(() => {});
    const pause = { outcome: joinable, origin };
    this.pausing.set(id, pause);

    try {
      const outcome = await this.sessionPauseResumeService.pauseSession(id, origin, callerSessionId, options);
      // A loop, and in this function: nothing may come between its last look and the end of the pause,
      // or a caller that joins in that gap is lost.
      let recorded = origin;
      while (outcome.paused && pause.origin !== recorded) {
        recorded = pause.origin;
        await this.recordJoinedPauseOrigin(id, recorded);
      }
      resolveOutcome(outcome);
      return outcome;
    } catch (err) {
      rejectOutcome(err);
      throw err;
    } finally {
      this.pausing.delete(id);
      // A pause that failed leaves the session live: what the outbox recorded meanwhile, and could not
      // deliver while the pause was in flight, is its to deliver again.
      const live = this.sessions.get(id);
      if (live) this.notificationOutbox?.kickSession(id, [...live.workers.keys()]);
    }
  }

  /** Write whose pause the one just made is. A failure is logged: the session is paused either way. */
  private async recordJoinedPauseOrigin(id: string, origin: PauseOrigin): Promise<void> {
    try {
      const pausedAt = (await this.sessionRepository.findById(id))?.pausedAt;
      if (pausedAt) await this.sessionRepository.setPauseOrigin(id, pausedAt, origin);
    } catch (err) {
      logger.error({ sessionId: id, origin, err }, 'Failed to record who paused the session');
    }
  }

  /** True while a pause for the session is in flight (see {@link pausing}). */
  isPausing(id: string): boolean {
    return this.pausing.has(id);
  }

  /**
   * True only when the session is live in memory, neither pausing nor being deleted, and has no worker with
   * this id. False for every state where the worker merely looks absent (paused, not yet loaded, etc.), so a
   * caller may destroy things on true.
   */
  isWorkerRemovedFromLiveSession(sessionId: string, workerId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || this.isPausing(sessionId) || this.isDeleting(sessionId)) return false;
    return !session.workers.has(workerId);
  }

  /** Whether an ownership conversion holds the session's lifecycle lock. */
  isConverting(id: string): boolean {
    return this.sessionPauseResumeService.peekLifecycleLockHolder(id) === 'conversion';
  }

  private assertNotPausingOrDeleting(sessionId: string): void {
    if (this.isDeleting(sessionId)) {
      throw new SessionDeletingError(sessionId);
    }
    if (this.isPausing(sessionId)) {
      throw new SessionPausingError(sessionId);
    }
  }

  /**
   * Resume a paused session: load from DB, create in-memory session, restore workers.
   * Delegates to SessionPauseResumeService.
   */
  async resumeSession(id: string, callerSessionId?: string): Promise<ResumeSessionOutcome | null> {
    // Prime username cache from the persisted row BEFORE the delegate runs,
    // so the public Session returned by resume already carries
    // createdByUsername. The fetch is cheap; the delegate will fetch again
    // internally for its own bookkeeping.
    const persisted = await this.sessionRepository.findById(id);
    if (persisted) await this.primeUsernameCache(persisted.createdBy);
    return this.guardResumeHold(id, () => this.sessionPauseResumeService.resumeSession(id, true, callerSessionId));
  }

  /**
   * Whether the server may act on its own on a session that is not running: not
   * shutting down, not being paused or deleted, and held by no operation.
   */
  mayTouchStoppedSession(id: string): boolean {
    return (
      !this.disposed &&
      !this.sessions.has(id) &&
      !this.isDeleting(id) &&
      !this.isPausing(id) &&
      this.sessionPauseResumeService.peekLifecycleLockHolder(id) === undefined
    );
  }

  /**
   * {@link resumeSession} for the server's own resume: only a session it paused
   * itself, and null without doing anything when it may not be touched.
   */
  async resumeSessionPausedByServer(id: string, runResumeCommand = false): Promise<ResumeSessionOutcome | null> {
    if (!this.mayTouchStoppedSession(id)) return null;
    const persisted = await this.sessionRepository.findById(id);
    if (persisted) await this.primeUsernameCache(persisted.createdBy);
    return this.guardResumeHold(id, () =>
      this.sessionPauseResumeService.resumeSessionPausedByServer(id, runResumeCommand));
  }

  /** Write the server's pause on a stopped session whose row has neither a pause time nor an owner. */
  async markSessionPausedByServer(id: string): Promise<boolean> {
    if (!this.mayTouchStoppedSession(id)) return false;
    return this.sessionPauseResumeService.markPausedByServer(id);
  }

  /** The folder check a resume applies. */
  checkSessionFolder(path: string): ReturnType<FolderChecker> {
    return this.checkFolder(path);
  }

  /**
   * Acquire the shared session-lifecycle exclusion as the
   * ownership-conversion holder (or its prepare step), so a concurrent ordinary
   * resume is rejected immediately for the whole duration.
   */
  acquireSessionLifecycleLock(
    sessionId: string,
    holder: 'conversion' | 'prepare' | 'parameters' | 'folder-repair' = 'conversion',
  ): boolean {
    return this.sessionPauseResumeService.acquireLifecycleLock(sessionId, holder);
  }

  /** Release the lock acquired via {@link acquireSessionLifecycleLock}. */
  releaseSessionLifecycleLock(sessionId: string): void {
    this.sessionPauseResumeService.releaseLifecycleLock(sessionId);
  }

  /**
   * Resume used only by `SessionOwnershipConversionService`'s own
   * continuation, bypassing the ordinary resume's lifecycle-lock guard
   * because the conversion itself already holds that lock.
   */
  async resumeSessionAsConversionContinuation(sessionId: string): Promise<ResumeSessionOutcome | null> {
    // Same username-cache priming as the ordinary resumeSession() above, so
    // the returned public Session carries createdByUsername for the NEW
    // (post-conversion) owner.
    const persisted = await this.sessionRepository.findById(sessionId);
    if (persisted) await this.primeUsernameCache(persisted.createdBy);
    return this.guardResumeHold(sessionId, () => this.sessionPauseResumeService.resumeAsLifecycleLockHolder(sessionId));
  }

  /**
   * Force delete a session, whether it's in memory or only in persistence.
   * Used for orphaned sessions that exist only in sessions.json.
   * Holds the lifecycle lock as a deletion for the whole run.
   * @returns true if session was deleted, false if not found
   * @throws SessionLifecycleBusyError while a resume or a conversion holds it
   * @throws SessionPausingError while a pause is in flight
   */
  async forceDeleteSession(id: string): Promise<boolean> {
    return this.withDeletionLock(id, () => this.forceDeleteSessionAsDeletionLockHolder(id));
  }

  /** {@link forceDeleteSession} for a caller that already holds the deletion lock. */
  async forceDeleteSessionAsDeletionLockHolder(id: string): Promise<boolean> {
    const inFlight = this.deleting.get(id);
    if (inFlight?.kind === 'force') return inFlight.promise;
    // A delete in flight does not cover a force (the orphaned-row cleanup): replace its entry, then run after it.
    return this.runDeletion(id, 'force', () => this.sessionDeletionService.forceDeleteSession(id), inFlight?.promise);
  }

  /**
   * Get all persisted sessions from the repository.
   * Useful for checking inactive sessions.
   */
  async getAllPersistedSessions(): Promise<PersistedSession[]> {
    return this.sessionRepository.findAll();
  }

  /**
   * Get all sessions that have agent workers using the specified agent ID.
   * Used to check if an agent can be safely deleted.
   */
  getSessionsUsingAgent(agentId: string): Session[] {
    const matchingSessions: Session[] = [];

    for (const session of this.sessions.values()) {
      const hasAgentWorker = Array.from(session.workers.values()).some(
        (worker) => worker.type === 'agent' && worker.agentId === agentId
      );
      if (hasAgentWorker) {
        matchingSessions.push(this.toPublicSession(session));
      }
    }

    return matchingSessions;
  }

  /**
   * Get all active sessions that belong to the specified repository.
   * Used to check if a repository can be safely deleted.
   */
  getSessionsUsingRepository(repositoryId: string): Session[] {
    const matchingSessions: Session[] = [];

    for (const session of this.sessions.values()) {
      if (session.type === 'worktree' && session.repositoryId === repositoryId) {
        matchingSessions.push(this.toPublicSession(session));
      }
    }

    return matchingSessions;
  }

  /**
   * Re-broadcast `session-updated` for every live worktree session of the
   * repository. Called after the repository's display name changed: each wire
   * session carries a `repositoryName` computed at conversion time, so clients
   * only see the new name once the session is projected and sent again.
   * A repository with no live session is not an error (nothing is sent).
   */
  notifyRepositorySessionsUpdated(repositoryId: string): void {
    for (const session of this.getSessionsUsingRepository(repositoryId)) {
      this.sessionLifecycleCallbacks?.onSessionUpdated?.(session);
    }
  }

  /**
   * Get all persisted session rows for a repository that are NOT currently
   * active in memory — paused sessions, plus any zombie row that is neither
   * active nor cleanly paused. Read without hydration (see
   * `SessionRepository.findSessionRefsByRepositoryId`), so a row that cannot
   * be hydrated is still included. This is the single writer for the
   * "inactive" half of the unregister-repository in-use gate; it replaces a
   * duplicate check that used to live in the DELETE /api/repositories/:id
   * route handler.
   */
  async getInactiveSessionsUsingRepository(
    repositoryId: string,
  ): Promise<Array<{ id: string; title?: string }>> {
    const activeSessions = this.getSessionsUsingRepository(repositoryId);
    const activeIds = new Set(activeSessions.map((s) => s.id));
    const refs = await this.sessionRepository.findSessionRefsByRepositoryId(repositoryId);
    return refs
      .filter((ref) => !activeIds.has(ref.id))
      .map((ref) => ({ id: ref.id, title: ref.title ?? undefined }));
  }

  // ========== Worker Operations (delegated to WorkerLifecycleManager) ==========

  /** Create a worker in the session. Delegates to WorkerLifecycleManager. */
  async createWorker(
    sessionId: string,
    request: CreateWorkerParams,
    startupPreference: StartupIntentPreference = 'fresh',
    initialPrompt?: string,
    templateVars?: Record<string, string>
  ): Promise<Worker | null> {
    this.assertNotPausingOrDeleting(sessionId);
    return this.workerLifecycleManager.createWorker(sessionId, request, startupPreference, initialPrompt, templateVars);
  }

  /** Get a worker by session and worker ID. */
  getWorker(sessionId: string, workerId: string): InternalWorker | undefined {
    return this.workerLifecycleManager.getWorker(sessionId, workerId);
  }

  /** Delete a worker from the session. */
  async deleteWorker(sessionId: string, workerId: string): Promise<boolean> {
    this.assertNotPausingOrDeleting(sessionId);
    let deleted = false;
    try {
      deleted = await this.endingPrepareIfReplaced(sessionId, workerId, () =>
        this.workerLifecycleManager.deleteWorker(sessionId, workerId),
      );
    } finally {
      // The worker stays: deliver what was held for it while the deletion ran.
      if (!deleted && this.sessions.get(sessionId)?.workers.has(workerId)) {
        this.notificationOutbox?.kickIfWaiting(sessionId, workerId);
      }
    }
    if (deleted) {
      this.notificationOutbox?.clearWorker(sessionId, workerId);
      await this.conversionHolds?.forget(sessionId, workerId);
    }
    return deleted;
  }

  /** Attach callbacks for a WebSocket connection to a worker. */
  attachWorkerCallbacks(sessionId: string, workerId: string, callbacks: WorkerCallbacks): string | null {
    return this.workerLifecycleManager.attachWorkerCallbacks(sessionId, workerId, callbacks);
  }

  /** Detach callbacks for a specific WebSocket connection. */
  detachWorkerCallbacks(sessionId: string, workerId: string, connectionId: string): boolean {
    return this.workerLifecycleManager.detachWorkerCallbacks(sessionId, workerId, connectionId);
  }

  /** Write input data to a worker's PTY. */
  writeWorkerInput(sessionId: string, workerId: string, data: string, origin?: InputOrigin): boolean {
    return this.workerLifecycleManager.writeWorkerInput(sessionId, workerId, data, origin);
  }

  /** Whether a server notification for the worker is stored instead of typed. */
  storesNotifications(sessionId: string, workerId: string): boolean {
    return this.conversionHolds?.storesNotifications(sessionId, workerId) ?? false;
  }

  /**
   * Stop every readiness wait still in flight without resolving it: their continuations (a deferred digest
   * flush) would run against state that is being torn down. Logs nothing.
   */
  cancelReadinessWaits(): void {
    for (const cancel of [...this.readinessWaitCancels]) cancel();
  }

  /**
   * Stop everything this manager keeps running on timers: held conversion messages, outbox retries and
   * readiness waits. Touches no database. Idempotent. After it, a new readiness wait never settles.
   */
  dispose(): void {
    this.disposed = true;
    this.currentConversationPoll.stop();
    this.workerManager.markServerShuttingDown();
    this.startupQuestionTodo.dispose();
    this.agentWaitingLog.dispose();
    this.disposeConversionHolds();
    this.disposeNotificationOutbox();
    this.cancelReadinessWaits();
    this.disposeActivityDetectors();
    unregisterLiveSessionManager(this);
  }

  private disposeActivityDetectors(): void {
    for (const session of this.sessions.values()) {
      for (const worker of session.workers.values()) {
        if (worker.type === 'agent') worker.activityDetector?.dispose();
      }
    }
  }

  /**
   * Server shutdown, after `dispose()`: save every session in memory, which
   * then persists no process id, in one transaction. Rows of other sessions
   * are not written. A session whose pause or deletion has taken over its row
   * refuses the save and is left to it.
   */
  async persistSessionsForShutdown(): Promise<void> {
    if (this.sessions.size === 0) return;
    const saveAll = async (executor?: Kysely<Database>): Promise<void> => {
      for (const session of this.sessions.values()) {
        try {
          await this.persistSession(session, executor);
        } catch (err) {
          if (err instanceof SessionPausingError || err instanceof SessionDeletingError) continue;
          throw err;
        }
      }
    };
    if (this.db) {
      await this.db.transaction().execute(saveAll);
    } else {
      await saveAll();
    }
  }

  /** Server shutdown: end every held message, keeping its rows. */
  disposeConversionHolds(): void {
    this.conversionHolds?.dispose();
  }

  /** Server shutdown: stop every notification retry timer and pending Enter, keeping the rows. */
  disposeNotificationOutbox(): void {
    this.notificationOutbox?.dispose();
    for (const pending of [...this.pendingEnters]) pending.cancel();
  }

  /**
   * Run a resume and make sure it cannot leave the outbox held. The hold is released by the resume flush;
   * if the resume ends (by returning or by throwing) without the flush having begun, the session may be
   * live and nothing else would ever release it.
   */
  private async guardResumeHold<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    // A hold that is already there belongs to an earlier resume of the same session, which this call may
    // have merely found live: only a hold this call installed is this call's to release.
    const before = this.resumeHolds.get(sessionId);
    try {
      return await run();
    } finally {
      const live = this.sessions.get(sessionId);
      if (live && this.resumeHolds.get(sessionId) === live && before !== live && !this.resumeFlushStarted.has(live)) {
        this.releaseResumeHold(sessionId, live);
      }
    }
  }

  /** End a session's resume hold (if it is still there) and let the outbox deliver what waited behind it. One operation. */
  private releaseResumeHold(sessionId: string, live: InternalSession): void {
    if (this.resumeHolds.get(sessionId) === live) this.resumeHolds.delete(sessionId);
    if (this.sessions.get(sessionId) === live) {
      this.notificationOutbox?.kickSession(sessionId, [...live.workers.keys()]);
    }
  }

  /**
   * A PTY was attached. Whatever waits for the worker is tried now; an agent's terminal that is not
   * ready yet is made ready by {@link isAgentPtyReady}, which kicks again when it is.
   */
  private onPtyAttached(sessionId: string, workerId: string): void {
    this.notificationOutbox?.kick(sessionId, workerId);
  }

  /**
   * Whether an agent's terminal can take a notification: the agent has started (the gate the resume flush
   * also waits for, see {@link waitForAgentWorkerReady}). A terminal that is not ready starts that wait
   * once, when something first needs it, and the outbox is kicked when it ends. The state belongs to the
   * terminal itself, so a terminal replaced meanwhile is not made ready by an older wait.
   */
  private isAgentPtyReady(sessionId: string, worker: InternalAgentWorker): boolean {
    const pty = worker.pty;
    if (pty === null) return false;
    if (this.readyAgentPtys.has(pty)) return true;
    if (this.msUntilAgentReady(worker) === 0) {
      this.logReadyUnderFloor(sessionId, worker);
      this.readyAgentPtys.add(pty);
      return true;
    }
    if (!this.waitingAgentPtys.has(pty)) {
      this.waitingAgentPtys.add(pty);
      void this.waitForAgentWorkerReady(sessionId, worker)
        .then((outcome) => {
          if (outcome === 'cap' && !worker.commandInjected) {
            // The agent never started (no login-shell sentinel): a cap is not readiness. The row stays and
            // the outbox's own retry timer asks again, which starts a new wait.
            this.waitingAgentPtys.delete(pty);
            return;
          }
          this.readyAgentPtys.add(pty);
          this.notificationOutbox?.kick(sessionId, worker.id);
        })
        .catch((err: unknown) => {
          logger.warn({ sessionId, workerId: worker.id, err }, 'Waiting for an agent worker before delivering waiting notifications failed');
        });
    }
    return false;
  }

  /**
   * Whether a notice may be typed into an agent terminal that is ready (the outbox asks only after
   * {@link isAgentPtyReady} said so).
   */
  private agentTypingGate(sessionId: string, workerId: string): TypingGate {
    const worker = this.sessions.get(sessionId)?.workers.get(workerId);
    // Not an agent worker: nothing to hold, the delivery attempt reports what is wrong.
    if (worker?.type !== 'agent') return 'go';
    if (worker.activityState === 'asking') return 'asking';
    if (worker.activityDetector?.isUserTyping()) return 'human-typing';
    // The activity state reads `idle` through a slow stream of output, so quiet is measured on the output itself.
    // A person's input counts too: Enter or Esc on a prompt leaves `asking` before the next screen is painted.
    const lastActivityAt = lastTerminalActivityAt(worker);
    const answering = worker.answerQuietUntil !== null && Date.now() < worker.answerQuietUntil;
    const quiet = !answering && (lastActivityAt === null || Date.now() - lastActivityAt >= this.idleGate.quietMs);
    return quiet ? 'go' : 'busy';
  }

  /**
   * Whether the outbox may deliver to the worker now: the session is live, no pause, deletion (of the
   * session or of the worker), resume flush or conversion hold is in the way.
   */
  private canDrainNotifications(sessionId: string, workerId: string): boolean {
    const live = this.sessions.get(sessionId);
    if (!live) return false;
    if (this.isPausing(sessionId) || this.isDeleting(sessionId)) return false;
    // While its deletion runs, nothing more reaches the worker. A finished deletion answers as usual, so that
    // what is left is dropped as addressed to a worker that is gone.
    if (this.workerManager.isWorkerDeleted(live, workerId) && !this.workerManager.isWorkerDeletionFinished(live, workerId)) {
      return false;
    }
    if (this.resumeHolds.get(sessionId) === live) return false;
    return !(this.conversionHolds?.storesNotifications(sessionId, workerId) ?? false);
  }

  /** Resize a worker's PTY. */
  resizeWorker(sessionId: string, workerId: string, cols: number, rows: number): boolean {
    return this.workerLifecycleManager.resizeWorker(sessionId, workerId, cols, rows);
  }

  /** Get the output buffer for a worker. */
  getWorkerOutputBuffer(sessionId: string, workerId: string): string {
    return this.workerLifecycleManager.getWorkerOutputBuffer(sessionId, workerId);
  }

  /** Get the current generation epoch for a worker (null if missing/git-diff). */
  getWorkerEpoch(sessionId: string, workerId: string): number | null {
    return this.workerLifecycleManager.getWorkerEpoch(sessionId, workerId);
  }

  /** Get the activity state for an agent worker. */
  getWorkerActivityState(sessionId: string, workerId: string): AgentActivityState | undefined {
    return this.workerLifecycleManager.getWorkerActivityState(sessionId, workerId);
  }

  /** Get worker output history from file with optional offset for incremental sync. */
  async getWorkerOutputHistory(
    sessionId: string,
    workerId: string,
    fromOffset?: number,
    maxLines?: number
  ): Promise<HistoryReadResult | null> {
    return this.workerLifecycleManager.getWorkerOutputHistory(sessionId, workerId, fromOffset, maxLines);
  }

  /** Serve a backwards history range for a worker (§5.1); null if missing/git-diff/no scope. */
  async getWorkerHistoryRange(
    sessionId: string,
    workerId: string,
    beforeOffset: number,
    maxBytes?: number
  ): Promise<HistoryRangeResult | null> {
    return this.workerLifecycleManager.getWorkerHistoryRange(sessionId, workerId, beforeOffset, maxBytes);
  }

  /** Get current output offset for a worker. */
  async getCurrentOutputOffset(sessionId: string, workerId: string): Promise<number> {
    return this.workerLifecycleManager.getCurrentOutputOffset(sessionId, workerId);
  }

  /** Whether a restart of the worker is in flight, so that another one would be refused. */
  isWorkerRestartInFlight(sessionId: string, workerId: string): boolean {
    return this.workerLifecycleManager.isRestartInFlight(sessionId, workerId);
  }

  /** Restart an agent worker, optionally changing agent or branch. */
  async restartAgentWorker(
    sessionId: string,
    workerId: string,
    startupPreference: StartupIntentPreference,
    agentId?: string,
    branch?: string
  ): Promise<Worker | null> {
    this.assertNotPausingOrDeleting(sessionId);
    const holds = this.conversionHolds;
    const wasHeld = holds?.isHeld(sessionId, workerId) ?? false;
    let flushing = false;
    // Set only if this call reaches its kill: an earlier restart's mark is not this call's to end.
    let mark: RestartMark | undefined;
    try {
      const worker = await this.endingPrepareIfReplaced(sessionId, workerId, () =>
        this.workerLifecycleManager.restartAgentWorker(
          sessionId, workerId, startupPreference, agentId, branch,
          (session, existing) => { mark = holds?.markRestarting(session, existing); },
        ),
      );
      let flushed: Promise<void> = Promise.resolve();
      if (worker && holds) {
        flushing = true;
        // Not awaited: the restart answers while the new CLI is still starting.
        flushed = holds.flushRestartedWorker(sessionId, workerId, wasHeld, mark).catch((err: unknown) => {
          logger.error({ sessionId, workerId, err }, 'Failed to flush a restarted worker');
        });
      }
      if (worker) {
        this.remindInBackground(sessionId, workerId, async () => {
          await flushed;
          await this.waitForWorkerReady(sessionId, workerId);
        });
      }
      return worker;
    } finally {
      // The flush ends the mark itself; a restart that never reached it must not leave one.
      if (!flushing && mark) holds?.abortRestart(sessionId, workerId, mark);
    }
  }

  /**
   * Restart a PTY `agent` worker AS an embedded-agent worker (cross-type
   * restart / conversion). Same worker slot/tab, same workerId; see
   * WorkerLifecycleManager.restartAgentWorkerAsEmbedded for the full
   * call-order contract.
   */
  async restartAgentWorkerAsEmbedded(
    sessionId: string,
    workerId: string,
    embeddedAgentId: string,
    branch?: string
  ): Promise<Worker | null> {
    this.assertNotPausingOrDeleting(sessionId);
    const worker = await this.endingPrepareIfReplaced(sessionId, workerId, () =>
      this.workerLifecycleManager.restartAgentWorkerAsEmbedded(sessionId, workerId, embeddedAgentId, branch),
    );
    if (worker) {
      await this.conversionHolds?.forget(sessionId, workerId);
      this.remindInBackground(sessionId, workerId, async () => {});
    }
    return worker;
  }

  /** Whether the server may add to a session on its own, by {@link mayTouchSession}. */
  managedSessionState(sessionId: string): ManagedSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) return 'not-loaded';
    return this.mayTouchSession(session) ? 'touchable' : 'not-now';
  }

  /**
   * Whether a terminal agent worker may be started by the server on its own: the rule of
   * {@link mayTouchWorker}, and also no restart in flight and no conversion hold.
   */
  managedStartState(sessionId: string, workerId: string): ManagedStartState {
    const session = this.sessions.get(sessionId);
    if (!session) return 'session-not-loaded';
    const worker = session.workers.get(workerId);
    if (worker?.type !== 'agent') return 'worker-gone';
    if (
      !this.mayTouchWorker(session, worker) ||
      this.workerLifecycleManager.isRestartInFlight(sessionId, workerId) ||
      (this.conversionHolds?.isHeld(sessionId, workerId) ?? false)
    ) {
      return 'not-now';
    }
    return worker.pty === null ? 'startable' : 'running';
  }

  /**
   * Whether the server may replace a session's folder: `running` or `stopped` by whether it is in memory,
   * `not-now` while it is being deleted, paused or resumed, is held by a conversion or a restart, or any
   * other operation holds its lifecycle lock.
   */
  managedFolderState(sessionId: string): ManagedFolderState {
    const session = this.sessions.get(sessionId);
    if (!session) return this.mayTouchStoppedSession(sessionId) ? 'stopped' : 'not-now';
    if (!this.mayTouchSession(session)) return 'not-now';
    for (const workerId of session.workers.keys()) {
      if (
        this.workerLifecycleManager.isRestartInFlight(sessionId, workerId) ||
        (this.conversionHolds?.isHeld(sessionId, workerId) ?? false)
      ) {
        return 'not-now';
      }
    }
    return 'running';
  }

  /** The OS user a session's processes run as. */
  sessionSpawnUsername(createdBy: string | undefined): Promise<string> {
    return resolveSpawnUsername(createdBy, this.userRepository);
  }

  /** @internal Exported for testing. {@link mayPollSave} for a worker named by id. */
  mayPollSaveWorker(sessionId: string, workerId: string): boolean {
    const session = this.sessions.get(sessionId);
    const worker = session?.workers.get(workerId);
    return session !== undefined && worker?.type === 'agent' && this.mayPollSave(session, worker);
  }

  /** Whether the current activation of the worker attached the session's initial prompt. */
  initialPromptAttached(sessionId: string, workerId: string): boolean {
    const worker = this.sessions.get(sessionId)?.workers.get(workerId);
    return worker?.type === 'agent' && worker.initialPromptAttached;
  }

  /** Call `listener` after a session has been deleted. */
  addSessionDeletedListener(listener: (sessionId: string) => void): void {
    this.sessionDeletedListeners.push(listener);
  }

  /** Restore a PTY worker, activating its PTY if needed after server restart. */
  async restoreWorker(sessionId: string, workerId: string): Promise<RestoreWorkerResult> {
    this.assertNotPausingOrDeleting(sessionId);
    return this.workerLifecycleManager.restoreWorker(sessionId, workerId);
  }

  /**
   * Write a memo for a session. Validates the session exists, writes to disk,
   * and fires the onMemoUpdated lifecycle callback for WebSocket broadcast.
   *
   * @returns The absolute file path of the written memo.
   */
  async writeMemo(sessionId: string, content: string): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const resolver = this.getPathResolverForSession(session);
    const filePath = await this.memoService.writeMemo(sessionId, content, resolver);
    // Re-check after async write: session may have been deleted during the write
    if (!this.sessions.has(sessionId)) {
      await this.memoService.deleteMemo(sessionId, resolver).catch(() => {});
      throw new Error(`Session deleted during memo write: ${sessionId}`);
    }
    this.sessionLifecycleCallbacks?.onMemoUpdated?.(sessionId, content);
    return filePath;
  }

  /**
   * Delete the memo for a session and fire the onMemoUpdated lifecycle
   * callback with an empty string (the wire deletion signal — see R4).
   * Tolerates a session that has no memo file (MemoService.deleteMemo does
   * not throw on ENOENT).
   */
  async deleteMemo(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const resolver = this.getPathResolverForSession(session);
    await this.memoService.deleteMemo(sessionId, resolver);
    this.sessionLifecycleCallbacks?.onMemoUpdated?.(sessionId, '');
  }

  /**
   * Read a memo for a session.
   *
   * @returns The memo content, or null if no memo exists.
   */
  async readMemo(sessionId: string): Promise<string | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const resolver = this.getPathResolverForSession(session);
    return this.memoService.readMemo(sessionId, resolver);
  }

  /**
   * Update session metadata (title)
   */
  async updateSessionMetadata(
    sessionId: string,
    updates: { title?: string }
  ): Promise<{ success: boolean; title?: string; error?: string }> {
    return this.sessionMetadataService.updateSessionMetadata(sessionId, updates);
  }

  /**
   * Write a session's link to its parent session, whether it is running or not. The stored row is
   * written before this resolves. False when nothing was written.
   */
  async setParentLink(
    sessionId: string,
    link: { parentSessionId: string; parentWorkerId: string },
  ): Promise<boolean> {
    return this.sessionMetadataService.setParentLink(sessionId, link);
  }

  /**
   * Sync worktreeId after an external branch change detected by fs.watch.
   * Unlike updateSessionMetadata, this does NOT rename the git branch.
   */
  async syncBranchFromGit(
    sessionId: string,
    newBranch: string
  ): Promise<{ success: boolean; branch?: string; error?: string }> {
    return this.sessionMetadataService.syncBranchFromGit(sessionId, newBranch);
  }

  /**
   * Get parsed environment variables from the repository associated with a session.
   * Returns an empty object if:
   * - Session is not a worktree session (quick sessions have no repository)
   * - RepositoryManager is not initialized (repositoryCallbacks not set)
   * - Repository is not found
   * - Repository has no envVars configured
   *
   * @param sessionId - Session ID to get repository env vars for
   * @returns Parsed environment variables as key-value pairs
   */
  // resolveSpawnUsername is now an imported standalone function from ./resolve-spawn-username.ts

  private async getRepositoryEnvVars(sessionId: string): Promise<Record<string, string>> {
    return this.repositoryEnvVarsOf(this.sessions.get(sessionId));
  }

  /** What a PTY worker of this session gets from its repository, also while the session is paused. */
  async getWorkerRepositoryEnvVars(sessionId: string): Promise<Record<string, string>> {
    return this.repositoryEnvVarsOf(this.sessions.get(sessionId) ?? (await this.sessionRepository.findById(sessionId)) ?? undefined);
  }

  private async repositoryEnvVarsOf(
    session: InternalSession | PersistedSession | undefined,
  ): Promise<Record<string, string>> {
    if (!session) {
      return {};
    }

    // Only worktree sessions have an associated repository
    if (session.type !== 'worktree') {
      return {};
    }

    const repository = this.repositoryEnvLookup.getRepositoryInfo(session.repositoryId);
    if (!repository) {
      return {};
    }

    // Parse and filter repository env vars to remove protected/dangerous variables
    const parsedEnvVars = parseEnvVars(repository.envVars);
    const filtered = filterRepositoryEnvVars(parsedEnvVars);

    // Fast path: skip DB + git calls when no values contain template placeholders.
    // Uses {{ as a heuristic signal. False positives (e.g., JSON values containing {{)
    // only cause unnecessary variable resolution, not incorrect behavior.
    const hasTemplates = Object.values(filtered).some(v => v.includes('{{'));
    if (!hasTemplates) return filtered;

    // Resolve template variables and apply substitution
    const vars = await this.resolveTemplateVars(session, repository.path);

    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(filtered)) {
      result[key] = substituteVariables(value, vars);
    }
    return result;
  }

  /**
   * Resolve the template variables ({{WORKTREE_NUM}}, {{BRANCH}}, {{REPO}},
   * {{WORKTREE_PATH}}) for a worktree session. Shared by repository env vars
   * and the pause / resume commands.
   */
  private async resolveTemplateVars(
    session: Pick<Extract<InternalSession, { type: 'worktree' }>, 'locationPath' | 'createdBy'>,
    repositoryPath: string,
  ): Promise<{ worktreeNum: number; branch: string; repo: string; worktreePath: string }> {
    const worktreeNum = await this.repositoryEnvLookup.getWorktreeIndexNumber(session.locationPath);
    const branch = await gitGetCurrentBranch(
      session.locationPath,
      await resolveSpawnUsername(session.createdBy, this.userRepository),
    );
    return {
      worktreeNum,
      branch,
      repo: resolveRepoTemplateName(repositoryPath),
      worktreePath: session.locationPath,
    };
  }

  /**
   * Run the repository's pause or resume command for a worktree session.
   * Resolves `undefined` when there is nothing to run. Never throws: a failure
   * is returned as `{ success: false, error }`.
   */
  /** The repository's non-blank pause or resume command for a worktree session, if any. */
  private configuredHookCommand(
    kind: 'pause' | 'resume',
    session: InternalSession,
  ): { command: string; repositoryPath: string } | undefined {
    if (session.type !== 'worktree') return undefined;
    const repository = this.repositoryEnvLookup.getRepositoryInfo(session.repositoryId);
    if (!repository) return undefined;
    const command = kind === 'pause' ? repository.pauseCommand : repository.resumeCommand;
    if (!command?.trim()) return undefined;
    return { command, repositoryPath: repository.path };
  }

  private async runSessionHookCommand(
    kind: 'pause' | 'resume',
    session: InternalSession,
    username: string,
    callerSessionId?: string,
  ): Promise<HookCommandResult | undefined> {
    if (session.type !== 'worktree' || !this.executeHookCommand) return undefined;
    const configured = this.configuredHookCommand(kind, session);
    if (!configured) return undefined;
    const { command, repositoryPath } = configured;

    let result: HookCommandResult;
    try {
      const { worktreeNum, branch, repo } = await this.resolveTemplateVars(session, repositoryPath);
      result = await this.executeHookCommand(
        command,
        session.locationPath,
        { worktreeNum, branch, repo },
        // No persisted origin-session tracking for update_repository's hook
        // fields yet (pending Architect ruling) -- the pause /
        // resume caller session id is known at CALL time, though, so it is
        // threaded through as provenance. `username` is the SAME run-time
        // identity the hook spawns as (already resolved via
        // `resolveSpawnUsername` upstream, never null) -- it is deliberately
        // NOT re-read from `session.createdBy` here, so the hook-execution
        // identity and the settings-resolution identity never diverge.
        await hookCallerContextFromOriginSession(callerSessionId ?? null, username, session.locationPath),
        username,
        serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS,
      );
    } catch (err) {
      result = { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
    }

    if (!result.success) {
      logger.warn(
        { sessionId: session.id, kind, error: result.error },
        'Session hook command failed',
      );
    }
    return result;
  }

  /**
   * The one save of a live session. Rejects with `SessionPausingError` from the
   * moment a pause has taken its snapshot, and with `SessionDeletingError` from
   * the moment a deletion has removed the session from memory (see
   * {@link SessionSaveGate}).
   */
  private persistSession(session: InternalSession, executor?: Kysely<Database>): Promise<void> {
    return this.sessionSaveGate.track(session, async () => {
      const persisted = this.sessionConverterService.toPersistedSession(session);
      await this.sessionRepository.save(persisted, executor);
    });
  }

  /** @internal Exported for testing. Whether a save of the session is still counted as in flight. */
  hasSessionSaveEntry(sessionId: string): boolean {
    return this.sessionSaveGate.hasEntry(sessionId);
  }

  private toPersistedSessionWithServerPid(session: InternalSession, serverPid: number | null): PersistedSession {
    return this.sessionConverterService.toPersistedSessionWithServerPid(session, serverPid);
  }

  /**
   * Compute the base directory for an in-memory session.
   * Throws `InvalidSessionDataScopeError` if the session is missing data_scope
   * (only possible for legacy rows before the Stage-2 refactor, or for
   * sessions that failed to populate scope at creation — both indicate the
   * session is orphaned).
   */
  private baseDirForSession(session: InternalSession, configDir: string): string {
    if (session.type === 'quick') {
      return computeSessionDataBaseDir(configDir, 'quick', null);
    }
    const { dataScope, dataScopeSlug } = session;
    if (dataScope === undefined || dataScope === null) {
      throw new InvalidSessionDataScopeError(`session ${session.id} has no persisted data scope`);
    }
    return computeSessionDataBaseDir(configDir, dataScope, dataScopeSlug ?? null);
  }

  /**
   * Compute the base directory for a persisted session row.
   * Throws `InvalidSessionDataScopeError` if scope is missing — callers that
   * operate on potentially-orphaned sessions must catch this explicitly.
   */
  private baseDirForPersistedSession(persisted: PersistedSession, configDir: string): string {
    if (persisted.type === 'quick') {
      return computeSessionDataBaseDir(configDir, 'quick', null);
    }
    if (persisted.dataScope === undefined || persisted.dataScope === null) {
      throw new InvalidSessionDataScopeError(`session ${persisted.id} has no persisted data scope`);
    }
    return computeSessionDataBaseDir(configDir, persisted.dataScope, persisted.dataScopeSlug ?? null);
  }

  /**
   * Resolve the session data path resolver for a session.
   * Throws if the session's scope cannot be resolved.
   */
  private getPathResolverForSession(session: InternalSession): SessionDataPathResolver {
    const configDir = getConfigDir();
    return new SessionDataPathResolver(this.baseDirForSession(session, configDir), configDir);
  }

  /**
   * Public accessor: return the path resolver for an in-memory session by id.
   * Returns null if the session is not in memory OR its scope is missing.
   * Callers should treat null as "cannot resolve path; surface an error".
   */
  getPathResolverForSessionId(sessionId: string): SessionDataPathResolver | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    try {
      return this.getPathResolverForSession(session);
    } catch {
      return null;
    }
  }

  /**
   * Resolve the session data path resolver from a persisted session.
   * Throws if scope is missing — see {@link baseDirForPersistedSession}.
   */
  private getPathResolverForPersistedSession(persisted: PersistedSession): SessionDataPathResolver {
    const configDir = getConfigDir();
    return new SessionDataPathResolver(this.baseDirForPersistedSession(persisted, configDir), configDir);
  }

  /**
   * Return the scope/slug pair usable as a job-cleanup payload for a session.
   * Returns null when scope is missing (orphaned) — callers should log and skip
   * the enqueue rather than fall back to `_quick/`.
   *
   * Wraps {@link resolveSessionScopePayload} with scope/type mismatch logging.
   */
  private getSessionScopeForCleanup(session: InternalSession): { scope: 'quick' | 'repository'; slug: string | null } | null {
    const payload = resolveSessionScopePayload(session);
    if (!payload && session.type === 'worktree' && session.dataScope && session.dataScope !== 'repository') {
      logger.warn(
        { sessionId: session.id, type: session.type, dataScope: session.dataScope },
        'Scope/type mismatch; treating as orphaned'
      );
    }
    return payload;
  }

  /**
   * Same as {@link getSessionScopeForCleanup} but for persisted-only sessions.
   */
  private getPersistedSessionScopeForCleanup(persisted: PersistedSession): { scope: 'quick' | 'repository'; slug: string | null } | null {
    const payload = resolveSessionScopePayload(persisted);
    if (!payload && persisted.type === 'worktree' && persisted.dataScope && persisted.dataScope !== 'repository') {
      logger.warn(
        { sessionId: persisted.id, type: persisted.type, dataScope: persisted.dataScope },
        'Scope/type mismatch; treating as orphaned'
      );
    }
    return payload;
  }

  private toPublicSession(session: InternalSession): Session {
    return this.sessionConverterService.toPublicSession(session);
  }

  // ========== Bulk Operations ==========

  /**
   * Restart all workers across all in-memory sessions that have a live
   * process: PTY-based agent workers, and embedded-agent workers that are
   * currently active. Executes sequentially to avoid resource spikes.
   * Each failure is logged and recorded but doesn't block other restarts.
   *
   * Terminal workers are always `skipped` -- they have no restart concept.
   * A dormant (idle-evicted, `subprocess === null`) embedded-agent worker is
   * also `skipped`: reactivating it would defeat the point of idle eviction.
   * A worker whose eviction is currently in flight is treated the same as
   * dormant, for the same reason -- classification and initiation are one
   * atomic operation inside `EmbeddedAgentWorkerService.restartIfActive`
   * (#1558), which closes the check-then-act TOCTOU a caller-side check used
   * to leave open; see that method's doc comment for the two interleavings
   * it closes.
   *
   * An active embedded-agent worker is restarted through the existing
   * ordinary deactivate/activate path (same as a manual restart), which
   * already carries Transcript Restore -- no new restart mechanism is
   * introduced for this worker kind.
   *
   * `scope` determines which sessions are eligible. `{ kind: 'operableBy',
   * userId }` restricts the loop to sessions the given user may operate on
   * (their own, or a shared-account session), per `canOperateSession` --
   * sessions outside that scope are silently omitted from the loop and the
   * result entirely, never reported as `skipped` (listing another user's
   * session/worker ids to a caller who may not operate them is itself a
   * leak). `{ kind: 'all' }` restarts every session unconditionally,
   * unaffected by ownership or `AUTH_MODE`.
   */
  async restartAllAgentWorkers(scope: RestartScope): Promise<RestartAllAgentWorkersResult> {
    const results: RestartAllAgentWorkersResultEntry[] = [];
    let omittedCount = 0;

    for (const session of this.sessions.values()) {
      if (scope.kind === 'operableBy' && !canOperateSession(session, scope.userId, this.sharedAccountLookup, serverConfig.AUTH_MODE)) {
        omittedCount++;
        continue;
      }

      const pausing = this.isPausing(session.id);

      for (const worker of session.workers.values()) {
        if (pausing && worker.type !== 'git-diff' && worker.type !== 'file-viewer') {
          // A pausing session is skipped, not restarted: its workers are
          // already down and a restart would revive them mid-pause.
          results.push({
            sessionId: session.id,
            workerId: worker.id,
            workerType: worker.type,
            outcome: 'skipped',
            error: 'Session is pausing',
          });
          continue;
        }

        if (worker.type === 'terminal') {
          results.push({ sessionId: session.id, workerId: worker.id, workerType: 'terminal', outcome: 'skipped' });
          continue;
        }

        if (worker.type === 'agent') {
          try {
            // 'system' resolves per worker: continue the existing
            // conversation when one exists, or deliver the session's
            // pending initial prompt when one is still owed -- never a
            // blanket fresh start.
            const restarted = await this.restartAgentWorker(session.id, worker.id, 'system');
            if (restarted) {
              results.push({ sessionId: session.id, workerId: worker.id, workerType: 'agent', outcome: 'restarted' });
            } else {
              results.push({
                sessionId: session.id,
                workerId: worker.id,
                workerType: 'agent',
                outcome: 'failed',
                error: 'restart returned null',
              });
            }
          } catch (err) {
            if (err instanceof WorkerRestartInProgressError) {
              results.push(skippedAsRestarting(session.id, worker.id, 'agent'));
              continue;
            }
            const message = err instanceof Error ? err.message : 'Unknown error';
            logger.error({ sessionId: session.id, workerId: worker.id, err }, 'Failed to restart agent worker in bulk operation');
            results.push({ sessionId: session.id, workerId: worker.id, workerType: 'agent', outcome: 'failed', error: message });
          }
          continue;
        }

        if (worker.type === 'git-diff' || worker.type === 'file-viewer') {
          // git-diff and file-viewer workers run in-process (no PTY, no
          // subprocess) and were never included in this bulk operation's
          // results; preserved as a silent skip rather than newly surfaced,
          // since they have no restart concept at all (unlike terminal
          // workers, which do have a live PTY process but are intentionally
          // excluded from restart).
          continue;
        }

        // worker.type === 'embedded-agent'
        try {
          // The gate is checked before restartIfActive classifies the worker:
          // mid-restart it would read as dormant.
          const outcome = await this.workerLifecycleManager.runExclusiveRestart(session.id, worker.id, () =>
            this.embeddedAgentWorkerService.restartIfActive(session.id, worker.id),
          );
          if (outcome === 'restarted') this.remindInBackground(session.id, worker.id, async () => {});
          results.push({ sessionId: session.id, workerId: worker.id, workerType: 'embedded-agent', outcome });
        } catch (err) {
          if (err instanceof WorkerRestartInProgressError) {
            results.push(skippedAsRestarting(session.id, worker.id, 'embedded-agent'));
            continue;
          }
          const message = err instanceof Error ? err.message : 'Unknown error';
          logger.error({ sessionId: session.id, workerId: worker.id, err }, 'Failed to restart embedded-agent worker in bulk operation');
          results.push({ sessionId: session.id, workerId: worker.id, workerType: 'embedded-agent', outcome: 'failed', error: message });
        }
      }
    }

    const restarted = results.filter((r) => r.outcome === 'restarted').length;
    const failed = results.filter((r) => r.outcome === 'failed').length;
    const skipped = results.filter((r) => r.outcome === 'skipped').length;

    logger.info({ restarted, failed, skipped }, 'Bulk restart all agent workers completed');
    logger.debug({ omitted: omittedCount }, 'Bulk restart: sessions omitted from scope');

    return { restarted, failed, skipped, results };
  }
}
