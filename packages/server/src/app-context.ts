/**
 * Application Context for Dependency Injection.
 *
 * This module provides centralized dependency management for the server.
 * All stateful services are created once and passed explicitly to routes and handlers.
 *
 * Benefits:
 * - Eliminates global singletons for better testability
 * - Makes dependencies explicit in constructors/factories
 * - Enables proper test isolation with in-memory databases
 */

import type { IsManagedSession } from './services/session-converter-service.js';
import * as fsPromises from 'fs/promises';
import type { Kysely } from 'kysely';
import type { Database } from './database/schema.js';
import type { JobQueue } from './jobs/job-queue.js';
import type { SessionRepository } from './repositories/session-repository.js';
import type { UserRepository } from './repositories/user-repository.js';
import type { SessionManager, WorkerReadinessConfig } from './services/session-manager.js';
import type { runAsUser, SpawnAsUserFn } from './services/privilege-elevation.js';
import type { EnsureMemoryDirFn } from './lib/memory-dir.js';
import type {
  inspectEmbeddedAgentSandboxConfig,
  resolveEmbeddedAgentSandboxConfig,
} from './services/embedded-agent-sandbox-config.js';
import { SandboxSettingsCheck } from './services/sandbox-settings-check.js';
import { hookRefusalReporter } from './services/hook-refusal-reporter.js';
import type { RepositoryManager } from './services/repository-manager.js';
import type { NotificationManager } from './services/notifications/notification-manager.js';
import type { AgentManager } from './services/agent-manager.js';
import type { EmbeddedAgentManager } from './services/embedded-agent-manager.js';
import type { TimerManager } from './services/timer-manager.js';
import type { ConditionalWakeupManager } from './services/conditional-wakeup-manager.js';
import type { InteractiveProcessManager } from './services/interactive-process-manager.js';
import type { SystemCapabilitiesService } from './services/system-capabilities-service.js';
import type { WorktreeService } from './services/worktree-service.js';
import type { RepositorySlackIntegrationService } from './services/notifications/repository-slack-integration-service.js';
import type { AuthUser, AppServerMessage, GitHubIssueSummary } from '@agent-console/shared';
import type { UserMode, assertSpawnCwdExists } from './services/user-mode.js';
import type { AnnotationService } from './services/annotation-service.js';
import type { InterSessionMessageService } from './services/inter-session-message-service.js';
import type { MessageTemplateRepository } from './repositories/message-template-repository.js';
import type { InboundWebhookEndpointRepository } from './repositories/webhook-endpoint-repository.js';
import type { ArtifactRepository } from './repositories/artifact-repository.js';
import type { BookmarkRepository } from './repositories/bookmark-repository.js';
import type { TodoRepository } from './repositories/todo-repository.js';
import type { McpServerPermissionRepository } from './repositories/mcp-server-permission-repository.js';
import type { NotificationCursorRepository } from './repositories/notification-cursor-repository.js';
import type { NotificationService } from './services/notification-service.js';
import type { SuggestSessionMetadataFn } from './services/session-metadata-suggester.js';
import type { OpenPrInfo } from './services/github-pr-service.js';
import type { GenerateRepositoryDescriptionFn } from './services/repository-description-generator.js';
import type { BranchWatcherService as BranchWatcherServiceType } from './services/branch-watcher-service.js';
import type { InboundIntegrationInstance } from './services/inbound/index.js';
import { initializeInboundIntegration } from './services/inbound/index.js';
import { runBootstrap } from './services/bootstrap/apply.js';
import { bootstrapEntryPlans, runBootstrapSessions, type BootstrapSessionDeps } from './services/bootstrap/apply-sessions.js';
import { ManagedSessionRecreation } from './services/bootstrap/managed-session-recreation.js';
import { isDeletionInProgress } from './services/worktree-deletion-service.js';
import { ManagedSessionCheck, type ManagedSessionCheckDeps } from './services/bootstrap/managed-session-check.js';
import { ManagedSessionKeeper } from './services/bootstrap/managed-session-keeper.js';
import { ManagedSessions } from './services/bootstrap/managed-sessions.js';
import { ManagedSessionResume } from './services/bootstrap/managed-session-resume.js';
import { createFolderNotice, createManagedSessionTelling } from './services/bootstrap/managed-session-telling.js';
import { ManagedSessionFolder } from './services/bootstrap/managed-session-folder.js';
import { createBootstrapSessionDeps, createRestartNotices } from './services/bootstrap/session-ports.js';
import { createWorktreeWithSession, setUpRecreatedWorktree } from './services/worktree-creation-service.js';
import { SqliteBootstrapBindingRepository } from './repositories/sqlite-bootstrap-binding-repository.js';
import { initializeDatabase, createDatabaseForTest, closeDatabase, getGlobalDatabase } from './database/connection.js';
import { JobQueue as JobQueueClass } from './jobs/job-queue.js';
import { registerJobHandlers } from './jobs/handlers.js';
import { registerWorktreeDeleteJobHandler } from './jobs/worktree-delete-job-handler.js';
import { SqliteSessionRepository } from './repositories/sqlite-session-repository.js';
import { SqliteRepositoryRepository } from './repositories/sqlite-repository-repository.js';
import { SqliteSharedAccountRepository } from './repositories/sqlite-shared-account-repository.js';
import type { SharedAccountRepository } from './repositories/shared-account-repository.js';
import { SessionManager as SessionManagerClass } from './services/session-manager.js';
import { RepositoryManager as RepositoryManagerClass } from './services/repository-manager.js';
import { NotificationManager as NotificationManagerClass } from './services/notifications/notification-manager.js';
import { SlackHandler } from './services/notifications/slack-handler.js';
import { AgentManager as AgentManagerClass } from './services/agent-manager.js';
import { SqliteAgentRepository } from './repositories/sqlite-agent-repository.js';
import { EmbeddedAgentManager as EmbeddedAgentManagerClass } from './services/embedded-agent-manager.js';
import { SqliteEmbeddedAgentRepository } from './repositories/sqlite-embedded-agent-repository.js';
import { AgentDirectory } from './services/agent-directory.js';
import { McpTokenRegistry } from './mcp/mcp-auth.js';
import { SqliteTimerRepository } from './repositories/sqlite-timer-repository.js';
import { SqliteConditionalWakeupRepository } from './repositories/sqlite-conditional-wakeup-repository.js';
import { SqliteUserRepository } from './repositories/sqlite-user-repository.js';
import { SystemCapabilitiesService as SystemCapabilitiesServiceClass } from './services/system-capabilities-service.js';
import { readDeployedSha } from './lib/deployed-sha.js';
import { createRunEnvironment } from './lib/run-identity.js';
import { SingleUserMode, MultiUserMode } from './services/user-mode.js';
import { SharedAccountRegistry } from './services/shared-account-registry.js';
import { UsernameLookupService } from './services/username-lookup.js';
import type { PtyProvider } from './lib/pty-provider.js';
import { getPtyProvider } from './lib/pty-provider.js';
import { serverConfig } from './lib/server-config.js';
import { createLogger } from './lib/logger.js';
import { TimerManager as TimerManagerClass } from './services/timer-manager.js';
import { toOnceDeliveryOutcome } from './lib/timer-delivery-outcome.js';
import { ConditionalWakeupManager as ConditionalWakeupManagerClass } from './services/conditional-wakeup-manager.js';
import { InteractiveProcessManager as InteractiveProcessManagerClass } from './services/interactive-process-manager.js';
import { routeProcessContent, routeProcessExit } from './services/process-output-router.js';
import { buildTimerNotificationFields, type PtyNotificationParams } from './lib/pty-notification.js';
import { WorktreeService as WorktreeServiceClass } from './services/worktree-service.js';
import { RepositorySlackIntegrationService as RepositorySlackIntegrationServiceClass } from './services/notifications/repository-slack-integration-service.js';
import { AnnotationService as AnnotationServiceClass } from './services/annotation-service.js';
import { InterSessionMessageService as InterSessionMessageServiceClass } from './services/inter-session-message-service.js';
import { renameLegacyMessageFiles } from './lib/message-file-migration.js';
import { WorkerOutputFileManager } from './lib/worker-output-file.js';
import { MemoService } from './services/memo-service.js';
import { SessionOwnershipConversionService } from './services/session-ownership-conversion-service.js';
import { ConversationCarryOver } from './services/conversation-carry-over.js';
import { readAgentWorkerConfigDir, readEmbeddedConfigDir } from './services/claude-config-dir.js';
import { createConversationExistenceReader } from './services/agents/conversation-existence.js';
import { createCurrentConversationReader } from './services/agents/current-conversation.js';
import {
  queueConversionMessage,
  sendConversionMessage,
  type ConversionMessageSenderDeps,
} from './services/conversion-message-queue.js';
import { ConversionPrepareState } from './services/conversion-prepare-state.js';
import { ConversionPrepareService } from './services/conversion-prepare-service.js';
import type { ConversionTrustHoldSeams } from './services/conversion-trust-hold.js';
import { resolveRequestUsername } from './services/resolve-spawn-username.js';
import { resolveConstructorEntryPath } from './services/embedded-agent-worker-service.js';
import { BranchWatcherService } from './services/branch-watcher-service.js';
import { suggestSessionMetadata } from './services/session-metadata-suggester.js';
import { fetchPullRequestUrl, findOpenPullRequest } from './services/github-pr-service.js';
import { getCurrentBranch } from './lib/git.js';
import { fetchGitHubIssue } from './services/github-issue-service.js';
import { generateRepositoryDescription } from './services/repository-description-generator.js';
import { RepositoryCloneService } from './services/repository-clone-service.js';
import { getSourceReposDir, getConfigDir } from './lib/config.js';
import { SqliteMessageTemplateRepository } from './repositories/sqlite-message-template-repository.js';
import { SqliteInboundWebhookEndpointRepository } from './repositories/sqlite-inbound-webhook-endpoint-repository.js';
import { SqliteArtifactRepository } from './repositories/sqlite-artifact-repository.js';
import { SqliteBookmarkRepository } from './repositories/sqlite-bookmark-repository.js';
import { SqliteTodoRepository } from './repositories/sqlite-todo-repository.js';
import { SqliteMcpServerPermissionRepository } from './repositories/sqlite-mcp-server-permission-repository.js';
import { SqliteNotificationCursorRepository } from './repositories/sqlite-notification-cursor-repository.js';
import { recordSessionsNeedingAttention } from './services/session-attention-recorder.js';
import { SandboxSettingsNotifier } from './services/sandbox-settings-notifier.js';
import { NotificationService as NotificationServiceClass } from './services/notification-service.js';

const logger = createLogger('app-context');

/**
 * Application context containing all stateful dependencies.
 *
 * All services are initialized once at startup and passed explicitly
 * to routes and handlers via Hono context variables.
 */
export interface AppContext {
  /** Kysely database instance */
  db: Kysely<Database>;

  /** Background job queue for async task processing */
  jobQueue: JobQueue;

  /** Wall clock for request-time decisions (signature tolerance, expiry). Injected so tests can pin it. */
  now: () => Date;

  /**
   * File-based worker output persistence (buffering, archival, restore
   * reads). Exposed on `AppContext` so `shutdownAppContext` can flush and
   * close it deterministically before the job queue and database go away
   * (the flush-after-shutdown reappearance). Exposed for shutdown; services
   * keep receiving it via deps -- no other consumer should reach through it.
   */
  workerOutputFileManager: WorkerOutputFileManager;

  /** Session persistence repository */
  sessionRepository: SessionRepository;

  /** Session and worker lifecycle management */
  sessionManager: SessionManager;

  /**
   * Which sessions the bootstrap config declares. The one function both the
   * session converter and the MCP tools ask.
   */
  isManagedSession: IsManagedSession;

  /** Repository registration and management */
  repositoryManager: RepositoryManager;

  /** Notification orchestration for outbound integrations */
  notificationManager: NotificationManager;

  /** System capabilities (VS Code availability, etc.) */
  systemCapabilities: SystemCapabilitiesService;

  /**
   * SHA of the commit currently deployed at this instance, read once at
   * startup from `<cwd>/.deploy-sha` (see `readDeployedSha`). `null` when no
   * deploy marker is present (e.g. `bun run dev`). Exposed read-only via
   * `GET /api/config`.
   */
  deployedSha: string | null;

  /** Agent definition management (built-in + custom agents) */
  agentManager: AgentManager;

  /** Embedded-agent definition management (OpenAI-compatible provider registry) */
  embeddedAgentManager: EmbeddedAgentManager;

  /** Cross-registry agent query adapter over agentManager + embeddedAgentManager (agent-surface migration PR-A) */
  agentDirectory: AgentDirectory;

  /**
   * Per-worker MCP bearer token registry (MCP caller identity). SessionManager mints
   * into it at embedded-agent activation; `/mcp` verifies against it. Shared
   * singleton so both sides use the same in-memory token map.
   */
  mcpTokenRegistry: McpTokenRegistry;

  /** Worktree management (create, remove, list, hooks) */
  worktreeService: WorktreeService;

  /** Repository-level Slack integration CRUD */
  repositorySlackIntegrationService: RepositorySlackIntegrationService;

  /** User authentication and PTY spawning mode */
  userMode: UserMode;

  /**
   * User identity repository — resolves a `users.id` UUID back to an OS
   * username / home dir. Exposed on AppContext so that MCP `delegate_to_worktree`
   * can resolve the parent session's `createdBy` for `runAsUser`
   * elevation.
   */
  userRepository: UserRepository;

  /** Registry of configured shared OS accounts (for shared-session creation) */
  sharedAccountRegistry: SharedAccountRegistry;

  /**
   * Shared-account storage repository: the registered-account SET plus
   * per-repository binding support. As of Release 2, this IS the source
   * `SharedAccountRegistry.createFromDb` builds its in-memory cache from at
   * startup, and what `routes/worktrees.ts`'s `shared: true` branch consults
   * (via `RepositoryManager.getSharedAccountUserId`) for which account a
   * repository's shared sessions run as. Still NOT consulted by
   * access-control (`isSharedUserId` / `Session.isShared` /
   * `assertCanOperateSession` consult only the in-memory SET, never the
   * binding); see `migrateToV47`'s doc comment in `database/connection.ts`.
   */
  sharedAccountRepository: SharedAccountRepository;

  /** Periodic timer management (persisted when repository is available) */
  timerManager: TimerManager;

  /** Conditional wakeup management (persisted; restored at startup) */
  conditionalWakeupManager: ConditionalWakeupManager;

  /** Interactive process management (in-memory, volatile) */
  interactiveProcessManager: InteractiveProcessManager;

  /** In-memory review annotation store */
  annotationService: AnnotationService;

  /** Inter-session message file management */
  interSessionMessageService: InterSessionMessageService;

  /** Suggest session metadata (branch name, title) from user prompt */
  suggestSessionMetadata: SuggestSessionMetadataFn;

  /** Inbound integration for processing external events (webhooks) */
  inboundIntegration: InboundIntegrationInstance;

  /**
   * The bootstrap config's session pass (sessions, children, timers), or null when there is nothing
   * to run. `index.ts` starts it once, after the server is listening, and does not await it; it never
   * throws. See docs/design/bootstrap-config.md section 7.
   */
  startBootstrapSessions: (() => Promise<void>) | null;
  /** The session keeper's life in this run; null where there can be none. */
  managedSessions: ManagedSessions | null;

  /** Broadcast a message to all connected app WebSocket clients */
  broadcastToApp: (msg: AppServerMessage) => void;

  /** Fetch PR URL for a branch; requestUsername elevates gh CLI */
  fetchPullRequestUrl: (
    branch: string,
    cwd: string,
    requestUsername: string | null,
  ) => Promise<string | null>;

  /** Find open PR for a branch; requestUsername elevates gh CLI */
  findOpenPullRequest: (
    branch: string,
    cwd: string,
    requestUsername: string | null,
  ) => Promise<OpenPrInfo | null>;

  /** Fetch GitHub issue; requestUsername elevates gh CLI */
  fetchGitHubIssue: (
    reference: string,
    repoPath: string,
    requestUsername: string | null,
  ) => Promise<GitHubIssueSummary>;

  /** Generate AI-powered repository description */
  generateRepositoryDescription: GenerateRepositoryDescriptionFn;

  /**
   * Clone-and-register repository service. Owns the in-memory
   * job state for `POST /api/repositories/clone` and the matching status
   * endpoint. Singleton across the process so polling sees the same state
   * the enqueue call mutated.
   */
  repositoryCloneService: RepositoryCloneService;

  /** Message template CRUD repository */
  messageTemplateRepository: MessageTemplateRepository;

  /** Inbound webhook endpoint repository (signed generic webhook receivers; secrets leave only via create/rotate) */
  inboundWebhookEndpointRepository: InboundWebhookEndpointRepository;

  /** HTML artifact metadata + storage repository (see docs/design/html-artifacts.md) */
  artifactRepository: ArtifactRepository;

  /** Bookmark CRUD repository */
  bookmarkRepository: BookmarkRepository;

  /** Human TODO list repository (see docs/design/human-todo-list.md) */
  todoRepository: TodoRepository;

  /** Writes the TODO item of a settings file that needs a fix. */
  sandboxSettingsNotifier: SandboxSettingsNotifier;
  /** Runs the settings checks whose findings {@link sandboxSettingsNotifier} records. */
  sandboxSettingsCheck: SandboxSettingsCheck;

  /**
   * MCP server permission repository (epic #1636 Phase 5 PR-2,
   * docs/design/embedded-agent-sdk-engine.md §4.5's "the approval record").
   */
  mcpServerPermissionRepository: McpServerPermissionRepository;

  /** Per-user notification read cursor repository (docs/design/notification-center.md §5) */
  notificationCursorRepository: NotificationCursorRepository;

  /** Composed notification read-model service (docs/design/notification-center.md §3) */
  notificationService: NotificationService;

  /** Branch watcher service for dynamic branch tracking */
  branchWatcherService: BranchWatcherServiceType;

  /** Converts a personal worktree session into a shared-account session (`POST /api/sessions/:id/convert-to-shared`) */
  sessionOwnershipConversionService: SessionOwnershipConversionService;

  /** In-memory state of the prepare step before a conversion; fed the workers' activity events */
  conversionPrepareState: ConversionPrepareState;

  /** Starts, repeats and cancels the prepare step (`/api/sessions/:id/convert-to-shared/prepare`) */
  conversionPrepareService: ConversionPrepareService;
}

/** Under the carry-over's bound on each step, so that a probe's shell is ended by the probe itself. */
const CONFIG_DIR_TIMEOUT_MS = 20_000;

/**
 * Wire the personal-to-shared session conversion, and its prepare step, to the services they drive.
 * Shared by the production and the test context so both build it identically.
 */
function buildSessionConversion(deps: {
  db: Kysely<Database>;
  sessionManager: SessionManager;
  repositoryManager: RepositoryManager;
  sharedAccountRegistry: SharedAccountRegistry;
  conditionalWakeupManager: ConditionalWakeupManager;
  worktreeService: WorktreeService;
  agentManager: AgentManager;
  embeddedAgentManager: EmbeddedAgentManager;
  userRepository: UserRepository;
  interactiveProcessManager: InteractiveProcessManager;
  interSessionMessageService: InterSessionMessageService;
  userMode: UserMode;
}): Pick<AppContext, 'sessionOwnershipConversionService' | 'conversionPrepareState' | 'conversionPrepareService'> {
  const { db, sessionManager, repositoryManager, sharedAccountRegistry, conditionalWakeupManager, worktreeService } = deps;
  const { agentManager, embeddedAgentManager, userRepository } = deps;
  const { interactiveProcessManager, interSessionMessageService, userMode } = deps;
  const conversionPrepareState = new ConversionPrepareState({
    countWakeups: (sessionId) => conditionalWakeupManager.listWakeups(sessionId).length,
    countProcesses: (sessionId) => interactiveProcessManager.countLiveProcesses(sessionId),
    broadcastSession: (sessionId) => sessionManager.broadcastSession(sessionId),
    findTerminalWorker: (sessionId, workerId) => {
      const worker = sessionManager.getWorker(sessionId, workerId);
      return worker?.type === 'agent' ? worker : null;
    },
    isEmbeddedWorkerServing: (sessionId, workerId) => sessionManager.isEmbeddedWorkerServing(sessionId, workerId),
  });
  sessionManager.setConversionPrepare(conversionPrepareState);
  conditionalWakeupManager.setCountChangeListener((sessionId) => conversionPrepareState.onCountsChanged(sessionId));
  interactiveProcessManager.setCountChangeListener((sessionId) => conversionPrepareState.onCountsChanged(sessionId));
  const messageDeps: ConversionMessageSenderDeps = {
    getLiveResolver: (sessionId) => sessionManager.getPathResolverForSessionId(sessionId),
    resolvePausedMessageTarget: (id) => sessionManager.resolvePausedMessageTarget(id),
    sendMessage: (params) => interSessionMessageService.sendMessage(params),
    deliverWorkerNotification: (s, w, params, options) => sessionManager.deliverWorkerNotification(s, w, params, options),
    discardDeferredNotifications: (id, sourceId) => sessionManager.discardDeferredNotifications(id, sourceId),
    removeMessageFile: (path) => fsPromises.rm(path, { force: true }),
  };
  const carryOver = new ConversationCarryOver({
    // Within the carry-over's own bound on each step.
    readConfigDir: async (engine, { sessionId, username, cwd }) =>
      engine === 'terminal'
        ? readAgentWorkerConfigDir({
            spawnPty: (request) => userMode.spawnPty(request),
            sessionId,
            username,
            cwd,
            repositoryEnvVars: await sessionManager.getWorkerRepositoryEnvVars(sessionId),
            // `expandTemplate` yields no variables for any command.
            templateEnv: {},
            timeoutMs: CONFIG_DIR_TIMEOUT_MS,
          })
        : readEmbeddedConfigDir({ username, cwd, timeoutMs: CONFIG_DIR_TIMEOUT_MS }),
    // The same fallback to the default agent the activation applies.
    getContinueTemplate: (agentId) =>
      ((agentId !== null ? agentManager.getAgent(agentId) : undefined) ?? agentManager.getDefaultAgent()).continueTemplate,
    getEmbeddedEngine: (embeddedAgentId) =>
      embeddedAgentId !== null ? embeddedAgentManager.getEmbeddedAgent(embeddedAgentId)?.engine : undefined,
    // Resolved exactly as the embedded-agent worker service resolves them for its own spawns.
    getEmbeddedProbeCommand: () => ({
      bunPath: serverConfig.EMBEDDED_AGENT_BUN_PATH,
      entryPath: resolveConstructorEntryPath(undefined, serverConfig.EMBEDDED_AGENT_ENTRY_PATH),
    }),
  });
  const sessionOwnershipConversionService = new SessionOwnershipConversionService({
    db,
    getAuthMode: () => serverConfig.AUTH_MODE,
    sharedAccountRegistry,
    getBoundSharedAccountUserId: (repositoryId) => repositoryManager.getSharedAccountUserId(repositoryId),
    findSession: async (sessionId) =>
      sessionManager.getSession(sessionId) ?? (await sessionManager.getPersistedSession(sessionId)),
    isSessionLive: (sessionId) => sessionManager.getSession(sessionId) !== undefined,
    pauseSession: (sessionId, options) => sessionManager.pauseSession(sessionId, 'user', undefined, options),
    resumeSession: (sessionId) => sessionManager.resumeSessionAsConversionContinuation(sessionId),
    acquireLifecycleLock: (sessionId) => sessionManager.acquireSessionLifecycleLock(sessionId),
    releaseLifecycleLock: (sessionId) => sessionManager.releaseSessionLifecycleLock(sessionId),
    resolveUsername: (userId) => resolveRequestUsername(userId, userRepository, { toolName: 'convert-to-shared' }),
    findUncarriableReason: (workers) => carryOver.findUncarriableReason(workers),
    getAgentPtyPid: (sessionId, workerId) => {
      const worker = sessionManager.getWorker(sessionId, workerId);
      return worker?.type === 'agent' ? (worker.pty?.pid ?? null) : null;
    },
    resolveClaudeDirectories: (input) => carryOver.resolveDirectories(input),
    readLiveConversations: (input) => carryOver.readLiveConversations(input),
    confirmLiveConversations: (input) => carryOver.confirmLiveConversations(input),
    refuseUnresolvableConversations: (input) => carryOver.refuseUnresolvable(input),
    carryOverConversations: (input) => carryOver.carry(input),
    countLiveProcesses: (sessionId) => interactiveProcessManager.countLiveProcesses(sessionId),
    queueAgentMessage: (sessionId, workerId, content) => queueConversionMessage(messageDeps, sessionId, workerId, content),
    preparedWorkerId: (sessionId) => conversionPrepareState.recipient(sessionId),
    endPrepare: (sessionId) => conversionPrepareState.remove(sessionId),
    markPrepareEnding: (sessionId) => conversionPrepareState.markEnding(sessionId),
    publishPausedSession: (sessionId) => sessionManager.publishPersistedSessionAsPaused(sessionId),
    conditionalWakeups: conditionalWakeupManager,
    bootstrapSafeDirectory: (username, path) => worktreeService.ensureSafeDirectoryForUser(username, path),
    removeSafeDirectory: (username, path) => worktreeService.removeSafeDirectoryForUser(username, path),
  });
  const conversionPrepareService = new ConversionPrepareService({
    state: conversionPrepareState,
    conversion: sessionOwnershipConversionService,
    isSessionLive: (sessionId) => sessionManager.getSession(sessionId) !== undefined,
    holds: sessionManager,
    acquireLifecycleLock: (sessionId) => sessionManager.acquireSessionLifecycleLock(sessionId, 'prepare'),
    releaseLifecycleLock: (sessionId) => sessionManager.releaseSessionLifecycleLock(sessionId),
    sendAgentMessage: (sessionId, workerId, content, options) =>
      sendConversionMessage(messageDeps, sessionId, workerId, content, options),
  });
  sessionManager.setPrepareReminder(conversionPrepareService);
  return { sessionOwnershipConversionService, conversionPrepareState, conversionPrepareService };
}

/**
 * Determine which `AGENT_CONSOLE_SHARED_USERNAME`-related boot warnings to
 * log for Release 2 of the shared-accounts design (the env var is no longer
 * consulted for session creation; see
 * docs/design/shared-orchestrator-session.md's rollout table). A pure
 * function so the four env-var/registry-state combinations are testable
 * without booting a full `AppContext`.
 *
 * @param envVarValue - the raw `AGENT_CONSOLE_SHARED_USERNAME` value (may be
 *   `undefined` or an empty string; both are treated as "unset").
 * @param registryEnabled - `sharedAccountRegistry.isEnabled()`, i.e. whether
 *   the DB-backed set is non-empty.
 * @returns zero, one, or two warning messages, in the order they should be
 *   logged.
 *
 * @internal Exported for testing.
 */
export function resolveSharedAccountEnvVarWarnings(
  envVarValue: string | undefined,
  registryEnabled: boolean,
): string[] {
  if (!envVarValue) return [];

  const warnings = [
    'AGENT_CONSOLE_SHARED_USERNAME is set but ignored since Release 2; remove it from the unit file',
  ];
  if (!registryEnabled) {
    warnings.push(
      'no shared accounts are registered in the DB while AGENT_CONSOLE_SHARED_USERNAME is set -- shared sessions are disabled until one is registered',
    );
  }
  return warnings;
}

/**
 * Options for creating the application context.
 */
export interface CreateAppContextOptions {
  /** Database path. Use ':memory:' for in-memory database (tests). */
  dbPath?: string;
  /** Job queue concurrency (default: 4) */
  jobConcurrency?: number;
  /** Callback to broadcast messages to app WebSocket clients */
  broadcastToApp?: (msg: AppServerMessage) => void;
}

/**
 * Create the application context for production.
 *
 * Initializes all services in the correct order:
 * 1. Database connection
 * 2. Job queue (depends on db)
 * 3. Repositories (depend on db)
 * 4. Agent manager (depends on repository)
 * 5. Notification services
 * 6. Managers (depend on repositories, job queue, and services above)
 * 7. Wire cross-dependencies between managers
 * 8. Inbound integration
 * 9. System capabilities
 *
 * @param options - Configuration options
 * @returns Initialized application context
 */
export async function createAppContext(
  options?: CreateAppContextOptions
): Promise<AppContext> {
  const dbPath = options?.dbPath;
  const jobConcurrency = options?.jobConcurrency ?? 4;

  // 1. Initialize database
  const db = await initializeDatabase(dbPath);
  logger.info({ dbPath: dbPath ?? 'default' }, 'Database initialized');

  // 2. Create job queue and worker output file manager
  const workerOutputFileManager = new WorkerOutputFileManager();
  const jobQueue = new JobQueueClass(db, {
    concurrency: jobConcurrency,
    completedRetentionMs: serverConfig.JOB_COMPLETED_RETENTION_DAYS * 24 * 60 * 60_000,
  });
  registerJobHandlers(jobQueue, workerOutputFileManager);
  await jobQueue.start();
  logger.info('JobQueue initialized and started');

  // 3. Create repositories and services that depend only on db
  const sessionRepository = new SqliteSessionRepository(db);
  const repositoryRepository = new SqliteRepositoryRepository(db);
  const sharedAccountRepository = new SqliteSharedAccountRepository(db);
  const messageTemplateRepository = new SqliteMessageTemplateRepository(db);
  const inboundWebhookEndpointRepository = new SqliteInboundWebhookEndpointRepository(db);
  const artifactRepository = new SqliteArtifactRepository(db);
  const bookmarkRepository = new SqliteBookmarkRepository(db);
  const todoRepository = new SqliteTodoRepository(db);
  const mcpServerPermissionRepository = new SqliteMcpServerPermissionRepository(db);
  const notificationCursorRepository = new SqliteNotificationCursorRepository(db);
  const notificationService = new NotificationServiceClass({
    artifactRepository,
    jobs: jobQueue,
    todoRepository,
    cursorRepository: notificationCursorRepository,
  });
  const worktreeService = new WorktreeServiceClass({ db });
  const annotationService = new AnnotationServiceClass();
  const interSessionMessageService = new InterSessionMessageServiceClass();
  // Runs before the server accepts any request, so no reader can race the rename.
  await renameLegacyMessageFiles(getConfigDir()).catch((err) =>
    logger.warn({ err }, 'Legacy message-file rename failed; continuing'),
  );
  const memoService = new MemoService();

  // 4. Create agent manager (needed by SessionManager)
  const agentRepository = new SqliteAgentRepository(db);
  const agentManager = await AgentManagerClass.create(agentRepository);

  // 4.1. Create embedded-agent manager (separate registry from AgentManager)
  const embeddedAgentRepository = new SqliteEmbeddedAgentRepository(db);
  const embeddedAgentManager = await EmbeddedAgentManagerClass.create(embeddedAgentRepository, { jobQueue });

  // 4.1.1. Cross-registry query adapter (agent-surface migration PR-A).
  // Stateless composite over agentManager + embeddedAgentManager.
  const agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: embeddedAgentManager });

  // 4.2. Create the MCP token registry. Shared by SessionManager (mints at
  // embedded-agent activation) and the /mcp route (verifies bearer tokens).
  const mcpTokenRegistry = new McpTokenRegistry();

  // 5. Create notification services (needed by SessionManager)
  const repositorySlackIntegrationService = new RepositorySlackIntegrationServiceClass(db);
  const slackHandler = new SlackHandler(repositorySlackIntegrationService);
  const notificationManager = new NotificationManagerClass(slackHandler);

  // 5.5. Create user mode (determines auth + PTY spawning strategy)
  const userRepository = new SqliteUserRepository(db);
  const ptyProvider = getPtyProvider(serverConfig.PTY_PROVIDER);
  const userMode = serverConfig.AUTH_MODE === 'multi-user'
    ? await MultiUserMode.create(ptyProvider, userRepository)
    : await SingleUserMode.create(ptyProvider, userRepository);
  logger.info(
    { authMode: serverConfig.AUTH_MODE, ptyProvider: serverConfig.PTY_PROVIDER },
    'User mode initialized',
  );

  // 5.6. Create shared account registry. Release 2: built from the DB-backed
  // `shared_accounts` table (SharedAccountRegistry.createFromDb), only when
  // AUTH_MODE=multi-user -- in AUTH_MODE=none shared sessions are not
  // meaningful. AGENT_CONSOLE_SHARED_USERNAME is no longer a session-creation
  // source; it is read below ONLY to decide whether to log the two boot
  // WARN lines described in docs/design/shared-orchestrator-session.md's
  // rollout table (resolveSharedAccountEnvVarWarnings).
  let sharedAccountRegistry: SharedAccountRegistry;
  if (serverConfig.AUTH_MODE === 'multi-user') {
    sharedAccountRegistry = await SharedAccountRegistry.createFromDb({
      sharedAccountRepository,
      userRepository,
    });
    for (const message of resolveSharedAccountEnvVarWarnings(
      serverConfig.AGENT_CONSOLE_SHARED_USERNAME,
      sharedAccountRegistry.isEnabled(),
    )) {
      logger.warn({}, message);
    }
  } else {
    if (serverConfig.AGENT_CONSOLE_SHARED_USERNAME) {
      logger.info({}, 'shared account: ignored in AUTH_MODE=none');
    }
    sharedAccountRegistry = SharedAccountRegistry.createDisabled();
  }

  // 6. Create managers. RepositoryManager is built FIRST so SessionManager can
  //    receive a ready-to-use RepositoryLookup at construction time (no late
  //    setters, no `isInitialized()` guards). See docs/design/session-data-path.md §5.
  const repositoryManager = await RepositoryManagerClass.create({
    repository: repositoryRepository,
    jobQueue,
    db,
  });

  // Sync username cache that backs Session.createdByUsername.
  // Primed by SessionManager at lifecycle boundaries.
  const usernameLookup = new UsernameLookupService(userRepository);

  const sandboxSettingsNotifier = new SandboxSettingsNotifier({
    todoRepository,
    userRepository,
    sharedAccountRegistry,
    broadcastToApp: options?.broadcastToApp ?? (() => {}),
  });
  const sandboxSettingsCheck = new SandboxSettingsCheck({ notifier: sandboxSettingsNotifier });
  worktreeService.setHookRefusalReporter(hookRefusalReporter(sandboxSettingsCheck, userRepository));

  // Made only where a session keeper can be: an unexpected agent exit is held for it from here on, since
  // the automatic resume and the session pass come before it.
  const managedSessions =
    serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE &&
    !serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN &&
    serverConfig.AUTH_MODE !== 'multi-user'
      ? new ManagedSessions()
      : null;
  // False until the session pass has made the keeper.
  const isManagedSession: IsManagedSession = (sessionId) =>
    managedSessions?.getKeeper()?.isManagedSession(sessionId) ?? false;

  const sessionManager = await SessionManagerClass.create({
    isManagedSession,
    onStartupQuestionWaiting: (sessionId, workerId) =>
      managedSessions?.getKeeper()?.reportStartupQuestion(sessionId, workerId),
    onUnexpectedAgentExit: managedSessions ? (exit) => managedSessions.relay.push(exit) : undefined,
    sandboxSettingsCheck,
    userMode,
    askCurrentConversation: createCurrentConversationReader({
      spawnPty: (request) => userMode.spawnPty(request),
    }),
    askConversationExistence: createConversationExistenceReader({
      spawnPty: (request) => userMode.spawnPty(request),
    }),
    runEnvironment: createRunEnvironment(),
    userRepository,
    sessionRepository,
    todoRepository,
    jobQueue,
    db,
    agentManager,
    embeddedAgentManager,
    mcpTokenRegistry,
    mcpServerPermissionRepository,
    notificationManager,
    annotationService,
    workerOutputFileManager,
    interSessionMessageService,
    memoService,
    repositoryLookup: {
      getRepositorySlug: (id) => repositoryManager.getRepositorySlug(id),
      withRegisteredRepository: (id, fn) => repositoryManager.withRegisteredRepository(id, () => fn()),
    },
    repositoryEnvLookup: {
      getRepositoryInfo: (id) => {
        const r = repositoryManager.getRepository(id);
        return r
          ? {
              name: r.name,
              path: r.path,
              envVars: r.envVars,
              pauseCommand: r.pauseCommand,
              resumeCommand: r.resumeCommand,
            }
          : undefined;
      },
      getWorktreeIndexNumber: (path) => worktreeService.getWorktreeIndexNumber(path),
    },
    executeHookCommand: (...args) => worktreeService.executeHookCommand(...args),
    sharedAccountLookup: sharedAccountRegistry,
    usernameLookup,
  });

  // 6.3. Record a human TODO item for every session needing attention
  // (unreadable or orphaned rows), and withdraw stale items for rows that
  // no longer need one. Best-effort: never throws.
  await recordSessionsNeedingAttention({
    sessionRepository,
    todoRepository,
    userRepository,
    getRepositoryName: (id) => repositoryManager.getRepository(id)?.name,
  });

  // 6.4. Register the worktree:delete job handler now that worktreeService,
  // repositoryManager, and sessionManager all exist. Registered separately
  // from registerJobHandlers (called early in step 2) -- see
  // registerWorktreeDeleteJobHandler's JSDoc for why. Safe relative to
  // jobQueue.start() (already called in step 2): registerHandler is just a
  // Map.set, and no worktree:delete job can be enqueued until the HTTP
  // route is live, i.e. after this function returns.
  registerWorktreeDeleteJobHandler(jobQueue, {
    deletionDeps: { worktreeService, sessionManager, repositoryManager, findOpenPullRequest, getCurrentBranch },
    broadcastToApp: options?.broadcastToApp ?? (() => {}),
  });

  // 6.5. Create timer manager with persistence
  const timerRepository = new SqliteTimerRepository(db);
  const timerManager = new TimerManagerClass(async (timer, fire) => {
    // A one-shot removes itself on 'delivered', 'gone', 'worker-removed' or 'unsupported' and tries again on
    // 'retry'; an interval timer is removed on 'worker-removed' or 'unsupported' only. The removal check runs
    // before any await, so it reads the session as it is at the tick.
    if (sessionManager.isWorkerRemovedFromLiveSession(timer.sessionId, timer.workerId)) return 'worker-removed';
    try {
      const result = await sessionManager.deliverWorkerNotification(
        timer.sessionId,
        timer.workerId,
        {
          kind: 'internal-timer',
          tag: 'internal:timer',
          fields: buildTimerNotificationFields(timer, fire),
          intent: 'inform',
        },
        // An interval timer keeps ONE waiting tick (the newer replaces the older); a one-shot has no next tick.
        timer.kind === 'once' ? undefined : { sourceId: `timer:${timer.id}`, replaceSourceId: true },
      );
      if (!result.ok) {
        logger.warn(
          { timerId: timer.id, sessionId: timer.sessionId, reason: result.reason, error: result.error },
          'Failed to deliver timer notification',
        );
      }
      // An interval timer deleted while this tick was on its way: what the tick recorded goes with it. At
      // shutdown the timer is not deleted (it is restored at the next start), so its tick stays.
      if (timer.kind !== 'once' && timerManager.isDeleted(timer.id)) {
        try {
          await sessionManager.discardDeferredNotifications(timer.sessionId, `timer:${timer.id}`);
        } catch (err) {
          logger.warn(
            { timerId: timer.id, sessionId: timer.sessionId, err },
            'Could not discard a waiting tick of the deleted timer',
          );
        }
      }
      return toOnceDeliveryOutcome(result);
    } catch (err) {
      logger.warn(
        { timerId: timer.id, sessionId: timer.sessionId, err },
        'Failed to deliver timer notification',
      );
      return 'retry';
    }
  }, timerRepository);

  // 6.6. Wire timer cleanup into session lifecycle
  sessionManager.setTimerCleanupCallback((sessionId) => {
    timerManager.deleteTimersBySession(sessionId);
  });
  sessionManager.setPersistedTimerCleanupCallback((sessionId) =>
    timerManager.deletePersistedTimersBySession(sessionId),
  );

  // 6.6.1. Restore persisted timers
  await timerManager.restoreTimers({
    isSessionLive: (sessionId) => sessionManager.getSession(sessionId) !== undefined,
  });

  // 6.6.2. Create conditional wakeup manager (persisted). Wires
  // sessionManager/repositoryManager so each periodic check
  // can re-resolve the calling session's caller-command context (embedded
  // vs. terminal, designated-Orchestrator status) at check time.
  const conditionalWakeupManager = new ConditionalWakeupManagerClass(
    async (wakeup) => {
      const ids = { wakeupId: wakeup.id, sessionId: wakeup.sessionId };
      try {
        const result = await sessionManager.deliverWorkerNotification(wakeup.sessionId, wakeup.workerId, {
          kind: 'internal-conditional-wakeup',
          tag: 'internal:conditional-wakeup',
          fields: {
            wakeupId: wakeup.id,
            status: wakeup.status,
            checkCount: String(wakeup.checkCount),
            message: wakeup.notificationMessage,
          },
          intent: 'inform',
        });
        if (!result.ok) {
          logger.warn({ ...ids, error: result.error }, 'Failed to deliver conditional wakeup notification');
        }
        return toOnceDeliveryOutcome(result);
      } catch (err) {
        logger.warn({ ...ids, err }, 'Failed to deliver conditional wakeup notification');
        return 'retry';
      }
    },
    undefined,
    sessionManager,
    repositoryManager,
    userRepository,
    undefined,
    undefined,
    undefined,
    new SqliteConditionalWakeupRepository(db),
  );

  // 6.6.3. Wire conditional wakeup cleanup into session lifecycle
  conditionalWakeupManager.setSandboxSettingsCheck(sandboxSettingsCheck);
  sessionManager.setConditionalWakeupCleanupCallback(async (sessionId) => {
    await conditionalWakeupManager.deleteWakeupsBySession(sessionId);
  });

  // 6.6.4. Suspend / resume timers and wakeups around a session pause
  sessionManager.registerPauseParticipant('timer', {
    suspend: (sessionId) => timerManager.suspendTimersBySession(sessionId),
    resume: (sessionId) => timerManager.resumeTimersBySession(sessionId),
  });
  sessionManager.registerPauseParticipant('conditional-wakeup', {
    suspend: (sessionId) => conditionalWakeupManager.suspendWakeupsBySession(sessionId),
    resume: (sessionId) => conditionalWakeupManager.resumeWakeupsBySession(sessionId),
  });

  // 6.6.5. Restore persisted conditional wakeups, after the participants above are registered: a
  // wakeup restored suspended is re-armed by them.
  await conditionalWakeupManager.restoreWakeups({
    isSessionLive: (sessionId) => sessionManager.getSession(sessionId) !== undefined,
    // A paused session is not in memory, so its workers are read from the persisted row.
    hasWorker: async (sessionId, workerId) => {
      const session = sessionManager.getSession(sessionId) ?? (await sessionManager.getPersistedSession(sessionId));
      return session?.workers.some((worker) => worker.id === workerId) ?? false;
    },
    currentOwner: async (sessionId) => {
      const session = sessionManager.getSession(sessionId) ?? (await sessionManager.getPersistedSession(sessionId));
      const createdBy = session?.createdBy;
      const username = await resolveRequestUsername(
        createdBy,
        userRepository,
        { toolName: 'restore-conditional-wakeup', sessionId },
        {
          logger: {
            warn: (payload) =>
              logger.warn(payload, 'Owner of a persisted conditional wakeup is not a user; not restoring it'),
          },
        },
      );
      return createdBy && username === null ? { resolved: false } : { resolved: true, username };
    },
  });

  // 6.7. Create interactive process manager (in-memory, volatile).
  // Stdout and response routing both go through the shared
  // `routeProcessContent` helper so `outputMode` ('pty' vs 'message') is
  // handled uniformly.
  const processRouterDeps = {
    getResolver: (sessionId: string) =>
      sessionManager.getPathResolverForSessionId(sessionId),
    deliverNotification: (sessionId: string, workerId: string, params: PtyNotificationParams) =>
      sessionManager.deliverWorkerNotification(sessionId, workerId, params),
    sendMessage: interSessionMessageService.sendMessage.bind(interSessionMessageService),
  };

  const interactiveProcessManager = new InteractiveProcessManagerClass(
    (process, output) => {
      // onOutput is fired from a synchronous debounce flush; the manager has
      // no caller awaiting its result, so failures are logged structurally
      // and discarded rather than propagated. (`writeResponse` is the
      // direction where caller-visible failure matters — see onResponse
      // below.)
      void routeProcessContent(processRouterDeps, {
        process,
        content: output,
        direction: 'stdout',
      }).catch((err) => {
        logger.warn(
          { processId: process.id, sessionId: process.sessionId, err },
          'Process output routing failed (stdout)',
        );
      });
    },
    (process) => {
      // Exit notifications now flow through the same per-process delivery
      // tail as stdout/response content (routeProcessExit enqueues behind
      // it), so an exit fired right after a still-in-flight message-mode
      // stdout write can no longer overtake it on the wire.
      // InteractiveProcessManagerClass's onExit callback is synchronous
      // (fire-and-forget); routeProcessExit is async, so this stays a
      // `void`-forwarded promise.
      void routeProcessExit(processRouterDeps, process);
    },
    // onResponse: in `pty` mode there is nothing to do (the subsequent stdout
    // flush carries the [internal:process] notif). In `message` mode, return the router's
    // promise so writeResponse awaits message-file delivery and can report
    // failure via a `false` result instead of silently lying about success.
    (process, content) => {
      if (process.outputMode === 'pty') {
        return;
      }
      return routeProcessContent(processRouterDeps, {
        process,
        content,
        direction: 'response',
      });
    },
  );

  // 6.8. Wire process cleanup into session lifecycle
  sessionManager.setProcessCleanupCallback((sessionId) => {
    interactiveProcessManager.deleteProcessesBySession(sessionId);
  });

  // 6.9. Create branch watcher service and wire into session lifecycle
  const branchWatcherService = new BranchWatcherService(async (sessionId, newBranch) => {
    await sessionManager.syncBranchFromGit(sessionId, newBranch);
  });
  await sessionManager.setBranchWatcherCallbacks({
    startWatching: (sessionId, locationPath, currentBranch) =>
      branchWatcherService.startWatching(sessionId, locationPath, currentBranch),
    stopWatching: (sessionId) => branchWatcherService.stopWatching(sessionId),
  });

  // 7. Wire cross-dependencies between managers
  repositoryManager.setDependencyCallbacks({
    getSessionsUsingRepository: (repoId) =>
      sessionManager.getSessionsUsingRepository(repoId),
    getInactiveSessionsUsingRepository: (repoId) =>
      sessionManager.getInactiveSessionsUsingRepository(repoId),
  });

  // 7.1. Construct the clone-and-register service. Singleton so
  // background jobs and polling share the same in-memory state map.
  const repositoryCloneService = new RepositoryCloneService({
    sourceReposDir: getSourceReposDir(),
    registrar: repositoryManager,
  });

  // Wire notification callbacks
  notificationManager.setSessionExistsCallback((sessionId) =>
    sessionManager.getSession(sessionId) !== undefined
  );

  // 8. Initialize inbound integration
  const inboundIntegration = initializeInboundIntegration({
    db,
    jobQueue,
    sessionManager,
    repositoryManager,
    broadcastToApp: options?.broadcastToApp ?? (() => {}),
  });

  // 9. Detect system capabilities and read the deployed-commit marker (if any)
  const systemCapabilities = new SystemCapabilitiesServiceClass();
  const [, deployedSha] = await Promise.all([
    systemCapabilities.detect(),
    readDeployedSha(),
  ]);

  // 10. Apply the bootstrap config (no-op unless AGENT_CONSOLE_BOOTSTRAP_FILE is set). Awaited, and
  // never throws: a broken file is one logged error, not a failed start.
  const bootstrapBindings = new SqliteBootstrapBindingRepository(db);
  const bootstrapHandoff = await runBootstrap({
    file: serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE,
    dryRun: serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN,
    repositories: repositoryManager,
    bindings: bootstrapBindings,
    endpoints: inboundWebhookEndpointRepository,
  });
  // A rejected file: there will be no keeper, so nothing is held for one.
  if (bootstrapHandoff === null) managedSessions?.stop();
  // The session pass needs the listening server (a new agent calls the MCP server), so it is not run
  // here: `index.ts` starts it after `Bun.serve`. Null when there is nothing for it to do.
  const startBootstrapSessions =
    bootstrapHandoff === null
      ? null
      : async () => {
          const buildSessionDeps = () =>
            createBootstrapSessionDeps({
              bindings: bootstrapBindings,
              sessionRepository,
              sessionManager,
              interSessionMessageService,
              repositoryManager,
              agentDirectory,
              worktreeService,
              userMode,
              timerManager,
              createWorktreeWithSession,
            });
          const records = await runBootstrapSessions({
            handoff: bootstrapHandoff,
            multiUser: serverConfig.AUTH_MODE === 'multi-user',
            // Built inside the pass's own try block, so a failure here is logged and not thrown.
            deps: buildSessionDeps,
          });
          // What the periodic check needs is built before the keeper is made or anything is registered: a
          // failure there leaves no keeper and lets the start-up go on.
          let checkParts: { entries: ManagedSessionCheckDeps['entries']; ports: BootstrapSessionDeps };
          try {
            checkParts = { entries: bootstrapEntryPlans(bootstrapHandoff), ports: buildSessionDeps() };
          } catch (error) {
            logger.error(
              { errorName: error instanceof Error ? error.name : 'unknown' },
              'The session keeper could not be started',
            );
            managedSessions?.stop();
            return;
          }
          managedSessions?.start(records, (managed) => {
            const keeper = new ManagedSessionKeeper(managed, {
              sessions: {
                managedStartState: (sessionId, workerId) => sessionManager.managedStartState(sessionId, workerId),
                restoreWorker: (sessionId, workerId) => sessionManager.restoreWorker(sessionId, workerId),
                sessionExists: async (sessionId) =>
                  (await sessionRepository.findAllSessionRefs()).some((ref) => ref.id === sessionId),
              },
              notices: createRestartNotices(sessionManager),
            });
            sessionManager.registerPauseParticipant('managed-session-keeper', {
              suspend: (sessionId) => keeper.pauseSession(sessionId),
              // Also called when a pause fails.
              resume: (sessionId) => keeper.resumeSession(sessionId),
            });
            sessionManager.addSessionDeletedListener((sessionId) => keeper.forgetSession(sessionId));
            let recreation: ManagedSessionRecreation | undefined;
            const resume = new ManagedSessionResume({
              keeper,
              sessions: {
                isLoaded: (sessionId) => sessionManager.managedSessionState(sessionId) !== 'not-loaded',
                mayTouch: (sessionId) => sessionManager.mayTouchStoppedSession(sessionId),
                findRow: (sessionId) => sessionRepository.findById(sessionId),
                markPausedByServer: (sessionId) => sessionManager.markSessionPausedByServer(sessionId),
                resume: (sessionId, runResumeCommand) =>
                  sessionManager.resumeSessionPausedByServer(sessionId, runResumeCommand),
              },
              folder: new ManagedSessionFolder({
                keeper,
                sessions: {
                  findRow: (sessionId) => sessionRepository.findById(sessionId),
                  folderState: (sessionId) => sessionManager.managedFolderState(sessionId),
                  pause: async (sessionId) => (await sessionManager.pauseSession(sessionId, 'server')).paused,
                  hold: (sessionId) =>
                    sessionManager.acquireSessionLifecycleLock(sessionId, 'folder-repair')
                      ? () => sessionManager.releaseSessionLifecycleLock(sessionId)
                      : null,
                  spawnUsername: (createdBy) => sessionManager.sessionSpawnUsername(createdBy),
                },
                repository: (repositoryId) => repositoryManager.getRepository(repositoryId),
                worktrees: {
                  findObstacle: ({ repoPath, worktreePath, branch, username }) =>
                    worktreeService.findLostWorktreeObstacle(repoPath, worktreePath, branch, username),
                  recreate: async ({ repoPath, worktreePath, branch, username }) =>
                    // A deletion of this folder may be under way without the session's lock yet.
                    isDeletionInProgress(worktreePath)
                      ? { outcome: 'not-lost' }
                      : worktreeService.recreateLostWorktree(repoPath, worktreePath, branch, username),
                  setUp: ({ repoPath, worktreePath, branch, username }, setupCommand) =>
                    setUpRecreatedWorktree(
                      { repoPath, setupCommand, worktreePath, branch, requestUsername: username },
                      worktreeService,
                    ),
                },
                notice: createFolderNotice(checkParts),
                checkFolder: (path) => sessionManager.checkSessionFolder(path),
                now: () => checkParts.ports.now(),
              }),
              checkFolder: (path) => sessionManager.checkSessionFolder(path),
              now: () => checkParts.ports.now(),
            });
            const check = new ManagedSessionCheck({
              keeper,
              looked: () => {
                resume.requestRun();
                recreation?.requestRun();
              },
              ...checkParts,
              sessions: {
                managedSessionState: (sessionId) => sessionManager.managedSessionState(sessionId),
                createWorker: (sessionId, params) => sessionManager.createWorker(sessionId, params),
              },
            });
            keeper.onStop(() => check.stop());
            keeper.onTrouble(
              createManagedSessionTelling({
                keeper,
                ...checkParts,
                todos: todoRepository,
                serverUserId: () => userMode.authenticate(() => undefined)?.id ?? null,
                broadcast: options?.broadcastToApp ?? (() => {}),
              }),
            );
            recreation = new ManagedSessionRecreation({
              keeper,
              isSessionTouchable: (sessionId) => sessionManager.managedSessionState(sessionId) === 'touchable',
              ...checkParts,
              timers: check,
              isWorktreeDeletionInProgress: isDeletionInProgress,
              broadcastSession: (sessionId) => sessionManager.broadcastSession(sessionId),
            });
            check.start();
            return keeper;
          });
          if (!managedSessions?.getKeeper()) return;
          // Clients may hold these sessions as they were before there was a keeper: send each again.
          for (const { sessionId } of records ?? []) {
            if (sessionId === undefined) continue;
            await sessionManager.broadcastSession(sessionId).catch((error: unknown) => {
              const errorName = error instanceof Error ? error.name : 'unknown';
              logger.warn({ sessionId, errorName }, 'Failed to send a managed session to the clients');
            });
          }
        };

  logger.info('All services initialized');

  return {
    db,
    jobQueue,
    workerOutputFileManager,
    sessionRepository,
    sessionManager,
    isManagedSession,
    repositoryManager,
    notificationManager,
    systemCapabilities,
    deployedSha,
    agentManager,
    embeddedAgentManager,
    agentDirectory,
    mcpTokenRegistry,
    worktreeService,
    repositorySlackIntegrationService,
    annotationService,
    interSessionMessageService,
    suggestSessionMetadata,
    userMode,
    userRepository,
    sharedAccountRegistry,
    sharedAccountRepository,
    timerManager,
    conditionalWakeupManager,
    interactiveProcessManager,
    inboundIntegration,
    startBootstrapSessions,
    managedSessions,
    broadcastToApp: options?.broadcastToApp ?? (() => {}),
    fetchPullRequestUrl,
    findOpenPullRequest,
    fetchGitHubIssue,
    generateRepositoryDescription,
    repositoryCloneService,
    messageTemplateRepository,
    inboundWebhookEndpointRepository,
    now: () => new Date(),
    artifactRepository,
    bookmarkRepository,
    todoRepository,
    sandboxSettingsNotifier,
    sandboxSettingsCheck,
    mcpServerPermissionRepository,
    notificationCursorRepository,
    notificationService,
    branchWatcherService,
    ...buildSessionConversion({
      db,
      sessionManager,
      repositoryManager,
      sharedAccountRegistry,
      conditionalWakeupManager,
      worktreeService,
      agentManager,
      embeddedAgentManager,
      userRepository,
      interactiveProcessManager,
      interSessionMessageService,
      userMode,
    }),
  };
}

/**
 * Options for creating a test context.
 */
export interface CreateTestContextOptions {
  /**
   * File path for the test database; default in-memory. Used by smokes
   * that need a second boot to read what a first boot persisted
   * (`scripts/smoke/check-embedded-agent-memory-layer.ts` seeds a
   * `claude-sdk` definition row through the real repository, then boots the
   * context under test so `EmbeddedAgentManager.initialize()` loads it
   * through the real startup path).
   */
  dbPath?: string;
  /** Custom session repository for mocking */
  sessionRepository?: SessionRepository;
  /** Custom notification manager for mocking */
  notificationManager?: NotificationManager;
  /** Custom system capabilities service for mocking */
  systemCapabilities?: SystemCapabilitiesService;
  /**
   * Deployed SHA to inject (default: `null`, matching production's
   * no-marker / `bun run dev` state). Avoids touching the filesystem in
   * tests that need a non-null value.
   */
  deployedSha?: string | null;
  /** Custom user mode for mocking */
  userMode?: UserMode;
  /**
   * PTY provider for the default `userMode` construction (ignored when
   * `overrides.userMode` is supplied). Defaults to the configured provider,
   * same resolution as `createAppContext` L401.
   */
  ptyProvider?: PtyProvider;
  /** Custom shared account registry for mocking */
  sharedAccountRegistry?: SharedAccountRegistry;
  /** Skip job queue start (useful for isolated unit tests) */
  skipJobQueueStart?: boolean;
  /**
   * MCP Streamable-HTTP base URL delivered to the embedded-agent loop's init
   * message. Threaded into SessionManager only when provided. A late-bound
   * closure works (SessionManager stores the function and calls it at
   * activation time), which lets an E2E test point the loop at an ephemeral
   * port known only after `Bun.serve` starts.
   */
  getMcpBaseUrl?: () => string;
  /**
   * Test seam for WorkerManager's `runAsUser`-shaped elevation calls (MCP
   * token file write/delete, prompt file write/delete). Threaded straight
   * through to `SessionManager.create()`'s own `runAsUserImpl` seam.
   * Defaults to `undefined`, which leaves `WorkerManager` on its own default
   * (the real `runAsUser`) -- production and every existing test context are
   * unaffected. The prompt-file write runs unconditionally whenever an
   * activated agent worker carries a non-empty `initialPrompt` (not gated on
   * auth mode), so integration tests that create such a worker and don't
   * want a real filesystem write should inject an always-success fake here.
   */
  runAsUserImpl?: typeof runAsUser;
  /**
   * Test seam for WorkerManager's pre-spawn cwd existence check. Threaded
   * straight through to `SessionManager.create()`'s own `assertSpawnCwdFn`
   * seam. Defaults to `undefined`, which leaves `WorkerManager` on its own
   * default (the real `assertSpawnCwdExists`) -- production and every
   * existing test context are unaffected. Tests whose `locationPath` is a
   * fictional string not seeded on the (possibly memfs-mocked) filesystem
   * should inject an always-success fake here.
   */
  assertSpawnCwdFn?: typeof assertSpawnCwdExists;
  /**
   * Test seam for `EmbeddedAgentWorkerService`'s subprocess spawn. Threaded
   * straight through to `SessionManager.create()`'s own `spawnAsUserFn`
   * seam. Defaults to `undefined`, which leaves `SessionManager` on its own
   * default (the real `spawnAsUser`) -- production and every existing test
   * context are unaffected. Without this, tests that need to fake an
   * embedded-agent subprocess spawn while going through `createTestContext`
   * have to construct their own `SessionManager.create(...)` directly,
   * duplicating this function's context wiring.
   */
  spawnAsUserFn?: SpawnAsUserFn;
  /**
   * Test/polarity seam for the memory layer's single injectable point
   * (`EmbeddedAgentWorkerServiceDeps.ensureMemoryDirFn`); `undefined` leaves
   * the service on its default `prepareMemoryDir`. The billed smoke
   * `scripts/smoke/check-embedded-agent-memory-layer.ts --expect-no-memory`
   * passes `async () => undefined` here. Test-context override only -- there
   * is no `createAppContext` (production) counterpart.
   */
  ensureMemoryDirFn?: EnsureMemoryDirFn;
  /**
   * Test seam for `EmbeddedAgentWorkerService`'s per-activation sandbox
   * policy resolution (Layer 2 PR D2 / #2359's integration test). Threaded
   * straight through to `SessionManager.create()`'s own
   * `resolveSandboxConfigFn` seam. Test-context override only -- there is no
   * `createAppContext` (production) counterpart.
   */
  resolveSandboxConfigFn?: typeof resolveEmbeddedAgentSandboxConfig;
  /**
   * Test seam: the reader behind the background and on-demand settings checks.
   * Defaults to a reader that reads nothing, so that the host's settings reach
   * no test; a test of the real reader passes it here.
   */
  inspectSandboxSettingsFn?: typeof inspectEmbeddedAgentSandboxConfig;
  /**
   * Test seam for the agent-worker readiness gate the resume digest waits on
   * (`SessionManager`'s `readiness` option); `undefined` keeps the production
   * constants. Test-context override only.
   */
  readiness?: Partial<WorkerReadinessConfig>;
  /**
   * How the hold of a converted session's completion message looks at the CLI
   * (`SessionManager`'s option of the same name). A mock PTY answers no probe,
   * so without it the look only ends by timing out.
   */
  conversionTrustHold?: ConversionTrustHoldSeams;
  /** Which sessions count as declared in the bootstrap config (default: none). */
  isManagedSession?: IsManagedSession;
  /** Callback to broadcast messages to app WebSocket clients (default: no-op). */
  broadcastToApp?: (msg: AppServerMessage) => void;
}

const inspectNoSandboxSettings: typeof inspectEmbeddedAgentSandboxConfig = async () => ({
  findings: [],
  config: null,
  checkedFiles: [],
  // Holds nothing, so that no existing item is taken for a removed drop-in.
  managedSettingsDropInDir: '/test/no-managed-settings.d',
  sandboxEnabledBySettings: false,
});

/**
 * Create an application context for tests.
 *
 * Uses an in-memory SQLite database for isolation.
 * Allows injecting test doubles for specific services.
 *
 * @param overrides - Optional test doubles to inject
 * @returns Test application context
 */
export async function createTestContext(
  overrides?: CreateTestContextOptions
): Promise<AppContext> {
  // Boot invariant: the data root exists before any session-data writer runs.
  // Production establishes it in `doInitializeDatabase` (connection.ts) for the
  // file-backed database; the in-memory test database skips that step, and the
  // trusted-root walker (`ensureTrustedDirChain`) verifies its root and never
  // creates it (docs/design/session-data-path.md section 2). Creating the ROOT
  // recursively here is the same shape as the old JSON writer's
  // `ensureConfigDir` -- it is the one directory the walker does not own.
  await fsPromises.mkdir(getConfigDir(), { recursive: true });

  // Standalone database for test isolation -- in-memory by default, or a
  // file path when `overrides.dbPath` is set (see CreateTestContextOptions).
  // This does NOT modify the global db variable, preventing test interference
  const db = await createDatabaseForTest(overrides?.dbPath);

  // Create job queue and worker output file manager
  const workerOutputFileManager = new WorkerOutputFileManager();
  const jobQueue = new JobQueueClass(db, { concurrency: 1 });
  registerJobHandlers(jobQueue, workerOutputFileManager);
  if (!overrides?.skipJobQueueStart) {
    await jobQueue.start();
  }

  // Use provided or create new session repository
  const sessionRepository =
    overrides?.sessionRepository ?? new SqliteSessionRepository(db);
  const repositoryRepository = new SqliteRepositoryRepository(db);
  const sharedAccountRepository = new SqliteSharedAccountRepository(db);
  const messageTemplateRepository = new SqliteMessageTemplateRepository(db);
  const inboundWebhookEndpointRepository = new SqliteInboundWebhookEndpointRepository(db);
  const artifactRepository = new SqliteArtifactRepository(db);
  const bookmarkRepository = new SqliteBookmarkRepository(db);
  const todoRepository = new SqliteTodoRepository(db);
  const mcpServerPermissionRepository = new SqliteMcpServerPermissionRepository(db);
  const notificationCursorRepository = new SqliteNotificationCursorRepository(db);
  const notificationService = new NotificationServiceClass({
    artifactRepository,
    jobs: jobQueue,
    todoRepository,
    cursorRepository: notificationCursorRepository,
  });
  const worktreeService = new WorktreeServiceClass({ db });
  const annotationService = new AnnotationServiceClass();
  const interSessionMessageService = new InterSessionMessageServiceClass();
  const memoService = new MemoService();

  // Create agent manager (needed by SessionManager)
  const agentRepository = new SqliteAgentRepository(db);
  const agentManager = await AgentManagerClass.create(agentRepository);

  // Create embedded-agent manager (separate registry from AgentManager)
  const embeddedAgentRepository = new SqliteEmbeddedAgentRepository(db);
  const embeddedAgentManager = await EmbeddedAgentManagerClass.create(embeddedAgentRepository, { jobQueue });

  // Cross-registry query adapter (agent-surface migration PR-A). Stateless
  // composite over agentManager + embeddedAgentManager.
  const agentDirectory = new AgentDirectory({ terminal: agentManager, embedded: embeddedAgentManager });

  // MCP token registry shared by SessionManager and (in production) the /mcp route.
  const mcpTokenRegistry = new McpTokenRegistry();

  // Use provided or create new notification manager (needed by SessionManager)
  const repositorySlackIntegrationService = new RepositorySlackIntegrationServiceClass(db);
  const notificationManager =
    overrides?.notificationManager ??
    new NotificationManagerClass(new SlackHandler(repositorySlackIntegrationService));

  // Create user mode
  const userRepository = new SqliteUserRepository(db);
  let userMode: UserMode;
  if (overrides?.userMode) {
    userMode = overrides.userMode;
  } else {
    userMode = await SingleUserMode.create(
      overrides?.ptyProvider ?? getPtyProvider(serverConfig.PTY_PROVIDER),
      userRepository
    );
  }

  // Test contexts default to a disabled shared account registry. Tests that
  // exercise shared-session paths inject their own registry via overrides.
  const sharedAccountRegistry = overrides?.sharedAccountRegistry
    ?? SharedAccountRegistry.createDisabled();

  // Create managers (with injected dependencies). RepositoryManager first so
  // SessionManager can receive a ready lookup at construction time.
  const repositoryManager = await RepositoryManagerClass.create({
    repository: repositoryRepository,
    jobQueue,
    db,
  });

  // Sync username cache that backs Session.createdByUsername.
  // Test contexts get a real cache backed by the in-memory UserRepository.
  const usernameLookup = new UsernameLookupService(userRepository);

  const sandboxSettingsNotifier = new SandboxSettingsNotifier({
    todoRepository,
    userRepository,
    sharedAccountRegistry,
    broadcastToApp: overrides?.broadcastToApp ?? (() => {}),
  });
  const sandboxSettingsCheck = new SandboxSettingsCheck({
    notifier: sandboxSettingsNotifier,
    inspect: overrides?.inspectSandboxSettingsFn ?? inspectNoSandboxSettings,
  });
  worktreeService.setHookRefusalReporter(hookRefusalReporter(sandboxSettingsCheck, userRepository));

  const isManagedSession: IsManagedSession = overrides?.isManagedSession ?? (() => false);

  const sessionManager = await SessionManagerClass.create({
    isManagedSession,
    sandboxSettingsCheck,
    userMode,
    userRepository,
    sessionRepository,
    todoRepository,
    jobQueue,
    db,
    agentManager,
    embeddedAgentManager,
    mcpTokenRegistry,
    mcpServerPermissionRepository,
    // Thread only when provided so default behavior (local /mcp URL) is
    // unchanged for tests that do not override it.
    ...(overrides?.getMcpBaseUrl ? { getMcpBaseUrl: overrides.getMcpBaseUrl } : {}),
    runAsUserImpl: overrides?.runAsUserImpl,
    assertSpawnCwdFn: overrides?.assertSpawnCwdFn,
    spawnAsUserFn: overrides?.spawnAsUserFn,
    ensureMemoryDirFn: overrides?.ensureMemoryDirFn,
    resolveSandboxConfigFn: overrides?.resolveSandboxConfigFn,
    ...(overrides?.readiness ? { readiness: overrides.readiness } : {}),
    conversionTrustHold: overrides?.conversionTrustHold,
    notificationManager,
    annotationService,
    workerOutputFileManager,
    interSessionMessageService,
    memoService,
    repositoryLookup: {
      getRepositorySlug: (id) => repositoryManager.getRepositorySlug(id),
      withRegisteredRepository: (id, fn) => repositoryManager.withRegisteredRepository(id, () => fn()),
    },
    repositoryEnvLookup: {
      getRepositoryInfo: (id) => {
        const r = repositoryManager.getRepository(id);
        return r
          ? {
              name: r.name,
              path: r.path,
              envVars: r.envVars,
              pauseCommand: r.pauseCommand,
              resumeCommand: r.resumeCommand,
            }
          : undefined;
      },
      getWorktreeIndexNumber: (path) => worktreeService.getWorktreeIndexNumber(path),
    },
    executeHookCommand: (...args) => worktreeService.executeHookCommand(...args),
    sharedAccountLookup: sharedAccountRegistry,
    usernameLookup,
  });

  // Record a human TODO item for every session needing attention (see the
  // analogous comment in createAppContext). The test context factory takes
  // the same path so a test seeding an unreadable/orphaned row before this
  // function finishes construction observes the recorded item.
  await recordSessionsNeedingAttention({
    sessionRepository,
    todoRepository,
    userRepository,
    getRepositoryName: (id) => repositoryManager.getRepository(id)?.name,
  });

  // Register the worktree:delete job handler now that worktreeService,
  // repositoryManager, and sessionManager all exist (see the analogous
  // comment in createAppContext for why this is a separate registration).
  registerWorktreeDeleteJobHandler(jobQueue, {
    deletionDeps: { worktreeService, sessionManager, repositoryManager, findOpenPullRequest, getCurrentBranch },
    broadcastToApp: overrides?.broadcastToApp ?? (() => {}),
  });

  // Wire cross-dependencies
  repositoryManager.setDependencyCallbacks({
    getSessionsUsingRepository: (repoId) =>
      sessionManager.getSessionsUsingRepository(repoId),
    getInactiveSessionsUsingRepository: (repoId) =>
      sessionManager.getInactiveSessionsUsingRepository(repoId),
  });

  // Clone-and-register service for the test context.
  const repositoryCloneService = new RepositoryCloneService({
    sourceReposDir: getSourceReposDir(),
    registrar: repositoryManager,
  });

  notificationManager.setSessionExistsCallback((sessionId) =>
    sessionManager.getSession(sessionId) !== undefined
  );

  // Create timer manager with persistence (no-op callback for tests)
  const timerRepository = new SqliteTimerRepository(db);
  const timerManager = new TimerManagerClass(() => {}, timerRepository);

  // Wire timer cleanup into session lifecycle
  sessionManager.setTimerCleanupCallback((sessionId) => {
    timerManager.deleteTimersBySession(sessionId);
  });
  sessionManager.setPersistedTimerCleanupCallback((sessionId) =>
    timerManager.deletePersistedTimersBySession(sessionId),
  );

  // Create conditional wakeup manager (no-op callback for tests). Wires
  // sessionManager/repositoryManager the same way the
  // production path above does.
  const conditionalWakeupManager = new ConditionalWakeupManagerClass(
    async () => 'delivered',
    undefined,
    sessionManager,
    repositoryManager,
    userRepository,
    overrides?.resolveSandboxConfigFn,
    undefined,
    undefined,
    new SqliteConditionalWakeupRepository(db),
  );
  conditionalWakeupManager.setSandboxSettingsCheck(sandboxSettingsCheck);
  sessionManager.setConditionalWakeupCleanupCallback(async (sessionId) => {
    await conditionalWakeupManager.deleteWakeupsBySession(sessionId);
  });
  sessionManager.registerPauseParticipant('timer', {
    suspend: (sessionId) => timerManager.suspendTimersBySession(sessionId),
    resume: (sessionId) => timerManager.resumeTimersBySession(sessionId),
  });
  sessionManager.registerPauseParticipant('conditional-wakeup', {
    suspend: (sessionId) => conditionalWakeupManager.suspendWakeupsBySession(sessionId),
    resume: (sessionId) => conditionalWakeupManager.resumeWakeupsBySession(sessionId),
  });

  // Create interactive process manager (no-op callbacks for tests)
  const interactiveProcessManager = new InteractiveProcessManagerClass(() => {}, () => {});

  // Wire process cleanup into session lifecycle
  sessionManager.setProcessCleanupCallback((sessionId) => {
    interactiveProcessManager.deleteProcessesBySession(sessionId);
  });

  // Initialize inbound integration
  const inboundIntegration = initializeInboundIntegration({
    db,
    jobQueue,
    sessionManager,
    repositoryManager,
    broadcastToApp: () => {},
  });

  // Use provided or detect system capabilities
  let systemCapabilities: SystemCapabilitiesService;
  if (overrides?.systemCapabilities) {
    systemCapabilities = overrides.systemCapabilities;
  } else {
    systemCapabilities = new SystemCapabilitiesServiceClass();
    await systemCapabilities.detect();
  }

  return {
    db,
    jobQueue,
    workerOutputFileManager,
    sessionRepository,
    sessionManager,
    isManagedSession,
    repositoryManager,
    notificationManager,
    systemCapabilities,
    deployedSha: overrides?.deployedSha ?? null,
    agentManager,
    embeddedAgentManager,
    agentDirectory,
    mcpTokenRegistry,
    worktreeService,
    repositorySlackIntegrationService,
    annotationService,
    interSessionMessageService,
    suggestSessionMetadata,
    userMode,
    userRepository,
    sharedAccountRegistry,
    sharedAccountRepository,
    timerManager,
    conditionalWakeupManager,
    interactiveProcessManager,
    inboundIntegration,
    startBootstrapSessions: null,
    managedSessions: null,
    broadcastToApp: overrides?.broadcastToApp ?? (() => {}),
    fetchPullRequestUrl,
    findOpenPullRequest,
    fetchGitHubIssue,
    generateRepositoryDescription,
    repositoryCloneService,
    messageTemplateRepository,
    inboundWebhookEndpointRepository,
    now: () => new Date(),
    artifactRepository,
    bookmarkRepository,
    todoRepository,
    sandboxSettingsNotifier,
    sandboxSettingsCheck,
    mcpServerPermissionRepository,
    notificationCursorRepository,
    notificationService,
    branchWatcherService: new BranchWatcherService(async () => {}),
    ...buildSessionConversion({
      db,
      sessionManager,
      repositoryManager,
      sharedAccountRegistry,
      conditionalWakeupManager,
      worktreeService,
      agentManager,
      embeddedAgentManager,
      userRepository,
      interactiveProcessManager,
      interSessionMessageService,
      userMode,
    }),
  };
}

/**
 * Shutdown and clean up all services in the application context.
 *
 * Should be called during server shutdown or after tests.
 *
 * @param context - The application context to shut down
 */
export async function shutdownAppContext(
  context: AppContext,
): Promise<void> {
  // Before anything else: no managed agent is started while the server goes down.
  context.managedSessions?.stop();
  // Stops the reply watches. First, so the disposals below broadcast no count change.
  context.conversionPrepareState.dispose();
  // Ends the held conversion messages (their rows are kept, their timers and output listeners stop), the
  // notification outbox retry timers and the readiness waits still in flight. First, before teardown below.
  context.sessionManager.dispose();
  // The process ids in the database end with this server. First among the teardown steps that wait, so a
  // service manager that runs out of patience later in the shutdown has not cut this one off.
  try {
    await context.sessionManager.persistSessionsForShutdown();
  } catch (err) {
    logger.error({ err }, 'Failed to save sessions at shutdown');
  }

  // Dispose timer manager, conditional wakeup manager, interactive process manager, and branch watcher
  context.timerManager.disposeAll();
  await context.conditionalWakeupManager.disposeAll();
  context.interactiveProcessManager.disposeAll();
  context.branchWatcherService.stopAll();

  // Cancel any pending clone-job eviction timers. Keeping a
  // pending setTimeout alive after the process tries to exit would block the
  // event loop; the eviction is purely an in-memory bookkeeping concern.
  context.repositoryCloneService.dispose();

  // Flush and close worker output persistence before the job queue and the
  // database go away. Process disposal above (interactiveProcessManager /
  // conditionalWakeupManager) runs first so any last append from a managed
  // process lands in the buffer before it is flushed here; the queue and db
  // are stopped last. Order is pinned by app-context.test.ts.
  //
  // `shutdown()` flushes with retain-and-report: a pre-commit failure keeps
  // the unwritten bytes in memory (reported via `retainedBytes`) rather than
  // silently dropping them; a post-commit failure reports `retainedBytes: 0`
  // because the bytes already landed on disk before the failure occurred (a
  // later step, such as segment rotation, is what failed). Any failures are
  // logged once here, as a single aggregate entry, and teardown continues
  // unconditionally to `jobQueue.stop()` and the database close below --
  // throwing on a disk failure at this point would leave the queue and the
  // database open, which is worse than the flush defect this is reporting.
  const { failures } = await context.workerOutputFileManager.shutdown();
  if (failures.length > 0) {
    logger.error(
      { failures: failures.map(({ sessionId, workerId, phase, retainedBytes }) => ({ sessionId, workerId, phase, retainedBytes })) },
      'worker output flush failed at shutdown; see failures for phase and retainedBytes',
    );
  }

  // Stop job queue
  await context.jobQueue.stop();

  // Dispose notification manager
  context.notificationManager.dispose();

  // Close database connection
  // Check if context.db is the same as global db to avoid double-destroy
  const isGlobalDb = context.db === getGlobalDatabase();

  if (isGlobalDb) {
    // Global db: always use closeDatabase() to ensure destroy + nullify
    // This prevents holding a destroyed instance in the global variable
    await closeDatabase();
  } else {
    // Test DB (separate instance): destroy directly
    await context.db.destroy();
  }

  logger.info('Application context shut down');
}

/**
 * Hono bindings for AppContext.
 *
 * Usage:
 * ```ts
 * const app = new Hono<AppBindings>();
 * app.use('*', async (c, next) => {
 *   c.set('appContext', appContext);
 *   await next();
 * });
 *
 * // In route handlers:
 * app.get('/api/sessions', (c) => {
 *   const { sessionManager } = c.get('appContext');
 *   // ...
 * });
 * ```
 */
export interface AppBindings {
  Variables: {
    appContext: AppContext;
    /** Authenticated user identity, set by auth middleware */
    authUser: AuthUser;
  };
}
