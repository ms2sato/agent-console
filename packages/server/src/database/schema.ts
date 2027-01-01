import type { Generated, Insertable, Selectable, Updateable } from 'kysely';
import type { JobStatus, JobType } from '@agent-console/shared';
import type { PauseOrigin } from '../repositories/persisted-types.js';

/**
 * Database table definitions for Kysely.
 * Represents the SQLite database schema.
 */
export interface Database {
  sessions: SessionsTable;
  workers: WorkersTable;
  repositories: RepositoriesTable;
  agents: AgentsTable;
  embedded_agents: EmbeddedAgentsTable;
  jobs: JobsTable;
  repository_slack_integrations: RepositorySlackIntegrationsTable;
  worktrees: WorktreesTable;
  inbound_event_notifications: InboundEventNotificationsTable;
  users: UsersTable;
  timers: TimersTable;
  message_templates: MessageTemplatesTable;
  artifacts: ArtifactsTable;
  user_notification_cursor: UserNotificationCursorTable;
  bookmarks: BookmarksTable;
  todos: TodosTable;
  todo_comments: TodoCommentsTable;
  todo_moves: TodoMovesTable;
  repository_orchestrator_sessions: RepositoryOrchestratorSessionsTable;
  mcp_server_permissions: McpServerPermissionsTable;
  mcp_server_path_permissions: McpServerPathPermissionsTable;
  shared_accounts: SharedAccountsTable;
  deferred_worker_notifications: DeferredWorkerNotificationsTable;
  inbound_webhook_endpoints: InboundWebhookEndpointsTable;
  inbound_webhook_deliveries: InboundWebhookDeliveriesTable;
  inbound_webhook_replies: InboundWebhookRepliesTable;
  bootstrap_bindings: BootstrapBindingsTable;
  conditional_wakeups: ConditionalWakeupsTable;
}

/**
 * Sessions table schema.
 * Stores session metadata with both worktree and quick session types.
 */
export interface SessionsTable {
  /** Primary key - UUID */
  id: string;
  /** Session type: 'worktree' or 'quick' */
  type: 'worktree' | 'quick';
  /** Working directory path */
  location_path: string;
  /** Server process ID that owns this session (null for orphaned sessions) */
  server_pid: number | null;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
  /** Initial prompt used to start the session */
  initial_prompt: string | null;
  /**
   * Whether `initial_prompt` has already been delivered as the session's
   * initial embedded-agent worker's first user message. SQLite
   * stores booleans as INTEGER 0/1; null for legacy rows predating v24.
   */
  initial_prompt_delivered: number | null;
  /** Human-readable title for the session */
  title: string | null;
  /** Repository ID for worktree sessions (null for quick sessions) */
  repository_id: string | null;
  /** Worktree identifier for worktree sessions (null for quick sessions) */
  worktree_id: string | null;
  /** ISO 8601 timestamp when session was paused (null = not paused) */
  paused_at: string | null;
  /** Who paused the session: 'user' | 'agent' | 'server'; null when not paused or not known. */
  paused_origin: PauseOrigin | null;
  /** Parent session ID that delegated this session (null for non-delegated sessions) */
  parent_session_id: string | null;
  /** Parent worker ID that delegated this session (null for non-delegated sessions) */
  parent_worker_id: string | null;
  /** User UUID (from users table) of the user who created this session (null for pre-multi-user sessions) */
  created_by: string | null;
  /**
   * User UUID (from users table) of the authenticated user who actually
   * created this session. For shared sessions this differs from created_by
   * (which is the shared account); for personal sessions it is left null
   * since it would equal created_by.
   * See docs/design/shared-orchestrator-session.md §"Schema Notes".
   */
  initiated_by: string | null;
  /** Data-location scope ('quick' | 'repository'); null for legacy rows and orphaned sessions. */
  data_scope: 'quick' | 'repository' | null;
  /** Slug for 'repository' scope; null for 'quick' scope and orphaned sessions. */
  data_scope_slug: string | null;
  /** Recovery state ('healthy' | 'orphaned'); has DEFAULT 'healthy'. */
  recovery_state: Generated<'healthy' | 'orphaned'>;
  /** Unix epoch ms when marked orphaned (null if healthy). */
  orphaned_at: number | null;
  /** Machine-readable orphan reason code (null if healthy). */
  orphaned_reason: string | null;
}

/**
 * Workers table schema.
 * Stores worker metadata with foreign key reference to sessions.
 */
export interface WorkersTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to sessions.id */
  session_id: string;
  /** Worker type: 'agent', 'terminal', 'git-diff', 'file-viewer', or 'embedded-agent' */
  type: 'agent' | 'terminal' | 'git-diff' | 'file-viewer' | 'embedded-agent';
  /** Display name for the worker */
  name: string;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
  /**
   * Process ID: the PTY process for agent/terminal workers, or the agent
   * subprocess for embedded-agent workers. Null for git-diff workers and for
   * inactive PTY / not-yet-activated embedded-agent workers.
   */
  pid: number | null;
  /** Agent ID for agent workers (null for other worker types) */
  agent_id: string | null;
  /** Base commit hash for git-diff workers (null for other worker types) */
  base_commit: string | null;
  /** Embedded agent definition ID for embedded-agent workers (null for other worker types) */
  embedded_agent_id: string | null;
  /** Eligibility marker for initial-prompt delivery (embedded-agent workers only; null for other types and legacy rows). See docs/glossary.md "Initial Prompt (Session)". */
  deliver_initial_prompt_on_activation: number | null;
  /** The worker's current Claude Agent SDK session id (embedded-agent workers with the `claude-sdk` engine only; null for other types and openai-api engine workers). See docs/design/embedded-agent-sdk-engine.md §4 "Process lifetime" row. */
  sdk_session_id: string | null;
  /**
   * Compaction's per-worker auto toggle (embedded-agent workers only; the
   * value is written but meaningless for other types). NOT NULL DEFAULT 1 --
   * ON is what the owner's 2026-08-28 decision means, and rows predating
   * migration v35 fall to ON for the same reason. See
   * docs/design/embedded-agent-worker.md "Compaction".
   */
  auto_compaction: Generated<number>;
  /**
   * Worker-persisted model override (agent workers only; null for other
   * types). Beats the agent definition's own template default; survives
   * server restart (agent-surface.md Ruling 3). NULL, never an empty string --
   * the wire schema rejects empty/whitespace input, so the storage layer
   * never sees a third state between "a real value" and "absent".
   */
  model: string | null;
  /**
   * Worker-persisted reasoning-effort override (agent workers only; null for
   * other types). Same persistence contract as `model`. See
   * docs/design/agent-surface.md "Model & Reasoning-Effort Parameters".
   */
  reasoning_effort: string | null;
  /**
   * Worker-persisted context-window override (embedded-agent workers only;
   * null for other types). A DIFFERENT fact from
   * `embedded_agents.context_window_tokens` (the definition-level default):
   * this is a per-worker override, meaningful only when this same worker's
   * `model` column is also set (agent-surface.md Ruling 4 -- a model
   * override with no window of its own means undeclared, never inherited
   * from the definition). See `resolveEffectiveContextWindow` in
   * `packages/server/src/services/embedded-agent-context-window.ts`.
   */
  context_window_tokens: number | null;
}

// Helper types for queries

/** Session row as returned from SELECT queries */
export type Session = Selectable<SessionsTable>;
/** Session data for INSERT queries */
export type NewSession = Insertable<SessionsTable>;
/** Session data for UPDATE queries */
export type SessionUpdate = Updateable<SessionsTable>;

/**
 * `NewSession` with every column required and explicit (no optional keys
 * from `Insertable`'s `Generated`-column handling) -- the `Row` type for
 * `conflictUpdateSet` (see `../repositories/conflict-update-set.ts`), whose
 * totality contract needs a row with no omitted keys.
 */
export type SessionRowFull = Required<NewSession>;

/** Worker row as returned from SELECT queries */
export type Worker = Selectable<WorkersTable>;
/** Worker data for INSERT queries */
export type NewWorker = Insertable<WorkersTable>;
/** Worker data for UPDATE queries */
export type WorkerUpdate = Updateable<WorkersTable>;

/** Same rationale as `SessionRowFull`, for `workers`. */
export type WorkerRowFull = Required<NewWorker>;

/**
 * Repositories table schema.
 * Stores registered git repository metadata.
 */
export interface RepositoriesTable {
  /** Primary key - UUID */
  id: string;
  /** Display name (usually directory name) */
  name: string;
  /** Absolute path to the repository */
  path: string;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
  /** Shell command to run after creating worktrees (added in v4) */
  setup_command: string | null;
  /** Shell command to run before deleting worktrees (added in v9) */
  cleanup_command: string | null;
  /** Shell command to run when a session of this repository is paused (added in v54) */
  pause_command: string | null;
  /** Shell command to run when a session of this repository is resumed (added in v54) */
  resume_command: string | null;
  /** Environment variables in .env format to apply to workers (added in v5) */
  env_vars: string | null;
  /** Brief description of the repository (added in v7) */
  description: string | null;
  /** Default agent ID for worktree creation (added in v10) */
  default_agent_id: string | null;
  /** Comma-separated label names that trigger issue:labeled routing (added in v40). */
  issue_trigger_labels: string | null;
  /** Bound shared account's users.id, or null when unbound (added in v47) */
  shared_account_user_id: string | null;
}

/** Repository row as returned from SELECT queries */
export type RepositoryRow = Selectable<RepositoriesTable>;
/** Repository data for INSERT queries */
export type NewRepository = Insertable<RepositoriesTable>;
/** Repository data for UPDATE queries */
export type RepositoryUpdate = Updateable<RepositoriesTable>;

/** Same rationale as `SessionRowFull`, for `repositories`. */
export type RepositoryRowFull = Required<NewRepository>;

/**
 * Agents table schema.
 * Stores agent definitions (both built-in and custom).
 */
export interface AgentsTable {
  /** Primary key - UUID */
  id: string;
  /** Display name */
  name: string;
  /** Command template for starting with initial prompt (required) */
  command_template: string;
  /** Command template for continuing conversation (optional) */
  continue_template: string | null;
  /** Command template for headless execution (optional) */
  headless_template: string | null;
  /** Human-readable description (optional) */
  description: string | null;
  /** Whether this is a built-in agent (1 for built-in, 0 for custom) */
  is_built_in: number;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
  /** JSON-serialized activity patterns (optional) */
  activity_patterns: string | null;
  /** Base agent ID for preset agents (optional, references agents.id) */
  base_agent_id: string | null;
}

/** Agent row as returned from SELECT queries */
export type AgentRow = Selectable<AgentsTable>;
/** Agent data for INSERT queries */
export type NewAgent = Insertable<AgentsTable>;
/** Agent data for UPDATE queries */
export type AgentUpdate = Updateable<AgentsTable>;

/** Same rationale as `SessionRowFull`, for `agents`. */
export type AgentRowFull = Required<NewAgent>;

/**
 * Embedded agents table schema.
 * Stores embedded-agent definitions (OpenAI-compatible provider + model),
 * a separate registry from `agents` (which describes terminal programs).
 */
export interface EmbeddedAgentsTable {
  /** Primary key - UUID */
  id: string;
  /** Display name (e.g. "Ollama qwen3:32b") */
  name: string;
  /** Human-readable description (optional) */
  description: string | null;
  /** Execution engine discriminant (SDK Engine Phase 1): 'openai-api' (existing OpenAI-compatible custom loop) or 'claude-sdk' (Claude Agent SDK subprocess). See docs/design/embedded-agent-sdk-engine.md §3.1. */
  engine: 'openai-api' | 'claude-sdk';
  /** OpenAI-compatible provider root URL. NULL for 'claude-sdk' engine rows (no provider secret crosses the server for that engine, §3.2); NOT NULL for 'openai-api' rows. */
  provider_base_url: string | null;
  /** Model id passed in the chat.completions request (openai-api) or to the SDK session (claude-sdk) -- both engines have a model */
  provider_model: string;
  /** Name of a key in the server-side key store (null = no auth, e.g. local LLMs) */
  provider_api_key_ref: string | null;
  /** System prompt prepended to every conversation (optional) */
  system_prompt: string | null;
  /** Max tool iterations per user turn (null = use default) */
  max_tool_iterations: number | null;
  /** JSON-serialized array of enabled builtin tool names (null = default read-only set applies downstream) */
  enabled_tools: string | null;
  /** JSON-serialized array of opt-in instruction-file paths (null = none configured) */
  instructions: string | null;
  /** Operator-declared model context window in tokens (Compaction); null = no denominator, so the ratio UI is disabled AND openai-api auto compaction can never fire */
  context_window_tokens: number | null;
  /** Auto-compaction threshold ratio 0..1 exclusive of 0 (Compaction, migration v36, replacing the three handoff_* columns); null = use DEFAULT_COMPACTION_THRESHOLD downstream */
  compaction_threshold: number | null;
  /** Per-provider capability flag: 1 = provider declares it can see images, 0/null = cannot (default). NULL for 'claude-sdk' engine rows, same convention as provider_base_url. */
  provider_supports_images: number | null;
  /** Builtin-definition marker (SDK Engine Phase 1), mirroring agents.is_built_in: 1 for the claude-sdk builtin, 0 for user-created definitions. Builtin definitions cannot be modified or deleted. */
  is_built_in: number;
  /** User UUID (from users table) of the creator */
  created_by: string;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
}

/** Embedded agent row as returned from SELECT queries */
export type EmbeddedAgentRow = Selectable<EmbeddedAgentsTable>;
/** Embedded agent data for INSERT queries */
export type NewEmbeddedAgent = Insertable<EmbeddedAgentsTable>;
/** Embedded agent data for UPDATE queries */
export type EmbeddedAgentUpdate = Updateable<EmbeddedAgentsTable>;

/** Same rationale as `SessionRowFull`, for `embedded_agents`. */
export type EmbeddedAgentRowFull = Required<NewEmbeddedAgent>;

/**
 * Jobs table schema.
 * Stores background job queue entries for async task processing.
 */
export interface JobsTable {
  /** Primary key - UUID */
  id: string;
  /** Job type identifier (e.g., 'cleanup:session-outputs') */
  type: JobType;
  /** JSON-serialized job payload */
  payload: string;
  /** Job status: pending, processing, completed, stalled */
  status: JobStatus;
  /** Priority (higher = processed first). Default: 0 */
  priority: number;
  /** Number of processing attempts. Default: 0 */
  attempts: number;
  /** Maximum retry attempts before marking as stalled. Default: 5 */
  max_attempts: number;
  /** Unix timestamp (ms) when the job can next be processed */
  next_retry_at: number;
  /** Last error message if job failed */
  last_error: string | null;
  /** Unix timestamp (ms) when job was created */
  created_at: number;
  /** Unix timestamp (ms) when job started processing */
  started_at: number | null;
  /** Unix timestamp (ms) when job completed */
  completed_at: number | null;
}

/** Job row as returned from SELECT queries */
export type JobRow = Selectable<JobsTable>;
/** Job data for INSERT queries */
export type NewJob = Insertable<JobsTable>;
/** Job data for UPDATE queries */
export type JobUpdate = Updateable<JobsTable>;

/**
 * Repository Slack Integrations table schema.
 * Stores per-repository Slack integration settings for outbound notifications.
 */
export interface RepositorySlackIntegrationsTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to repositories.id */
  repository_id: string;
  /** Slack webhook URL */
  webhook_url: string;
  /** Whether integration is enabled (0 = disabled, 1 = enabled) */
  enabled: number;
  /** Creation timestamp as ISO 8601 string */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string */
  updated_at: Generated<string>;
}

/** Repository Slack integration row as returned from SELECT queries */
export type RepositorySlackIntegrationRow = Selectable<RepositorySlackIntegrationsTable>;
/** Repository Slack integration data for INSERT queries */
export type NewRepositorySlackIntegration = Insertable<RepositorySlackIntegrationsTable>;
/** Repository Slack integration data for UPDATE queries */
export type RepositorySlackIntegrationUpdate = Updateable<RepositorySlackIntegrationsTable>;

/** Same rationale as `SessionRowFull`, for `repository_slack_integrations`. */
export type RepositorySlackIntegrationRowFull = Required<NewRepositorySlackIntegration>;

/**
 * Worktrees table schema.
 * Stores worktree index data, replacing the JSON-based worktree-indexes.json.
 */
export interface WorktreesTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to repositories.id */
  repository_id: string;
  /** Absolute path to the worktree directory (unique) */
  path: string;
  /** Index number for worktree naming (e.g., wt-001-xxxx) */
  index_number: number;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
}

/** Worktree row as returned from SELECT queries */
export type WorktreeRow = Selectable<WorktreesTable>;
/** Worktree data for INSERT queries */
export type NewWorktree = Insertable<WorktreesTable>;
/** Worktree data for UPDATE queries */
export type WorktreeUpdate = Updateable<WorktreesTable>;

/**
 * Inbound Event Notifications table schema.
 * Tracks delivery of inbound events to session/worker targets for idempotency.
 */
export interface InboundEventNotificationsTable {
  /** Primary key - UUID */
  id: string;
  /** Job ID that triggered this notification */
  job_id: string;
  /** Target session ID */
  session_id: string;
  /** Target worker ID */
  worker_id: string;
  /** Handler that processed this notification */
  handler_id: string;
  /** Event type (e.g., 'ci:completed') */
  event_type: string;
  /** Human-readable event summary */
  event_summary: string;
  /**
   * Notification status: `'pending'` means a processing attempt is
   * currently in flight, OR a prior attempt ran the handler and its
   * terminal bookkeeping write (`markNotificationDelivered` /
   * `markNotificationFailed`) failed -- the outcome is unconfirmed; see
   * the accompanying error/warn log line naming this row. Never re-run
   * the handler for a `'pending'` row. `'delivered'` means the handler
   * completed without a delivery failure (includes "nothing to do
   * here"). `'failed'` means the handler determined delivery should
   * happen and it did not -- both are terminal statuses, never retried.
   * A `'pending'` row is NEVER administratively closed out as either
   * terminal status on a later job retry -- doing so would risk
   * recording a known delivery failure as a successful delivery (or
   * vice versa).
   */
  status: 'pending' | 'delivered' | 'failed';
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Timestamp when notification was delivered (null if pending) */
  notified_at: string | null;
}

/** Inbound event notification row as returned from SELECT queries */
export type InboundEventNotification = Selectable<InboundEventNotificationsTable>;
/** Inbound event notification data for INSERT queries */
export type NewInboundEventNotification = Insertable<InboundEventNotificationsTable>;

/**
 * Users table schema.
 * Stores user identity with UUID primary key for stable cross-reference.
 */
export interface UsersTable {
  /** Primary key - UUID (app's stable identifier) */
  id: string;
  /** OS numeric user ID (nullable for future non-OS auth) */
  os_uid: number | null;
  /** Current OS username */
  username: string;
  /** Home directory path */
  home_dir: string;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Last update timestamp as ISO 8601 string */
  updated_at: string;
  /**
   * Per-user claude.ai connectors toggle: when set, this user's
   * `claude-sdk` embedded-agent workers are spawned with the SDK's own
   * claude.ai connectors (Google Drive, Gmail, etc.) disabled. NOT NULL
   * DEFAULT 0 -- OFF is the default, meaning connectors stay ON for every
   * existing user and every user created before this column's migration.
   * Read fresh at every worker activation
   * (`resolve-disable-claude-ai-connectors.ts`), never cached on `AuthUser`
   * or the JWT. See docs/design/embedded-agent-sdk-engine.md §4.5.
   */
  disable_claude_ai_connectors: Generated<number>;
}

/** User row as returned from SELECT queries */
export type UserRow = Selectable<UsersTable>;
/** User data for INSERT queries */
export type NewUser = Insertable<UsersTable>;
/** User data for UPDATE queries */
export type UserUpdate = Updateable<UsersTable>;

/**
 * Same rationale as `SessionRowFull`, for `users` -- except
 * `disable_claude_ai_connectors`, deliberately omitted: its sole writer is
 * `setPreferences` (`sqlite-user-repository.ts`), and `upsertByOsUid`'s
 * identity-sync upsert must never write it. Because `conflictUpdateSet`
 * derives its update set from the row's own keys, omitting the key here
 * (rather than adding it to the immutable list) is what keeps it out of
 * BOTH the insert and the ON CONFLICT SET clause -- the insert relies on
 * the column's own `DEFAULT 0`, exactly as today.
 */
export type UserRowFull = Required<Omit<NewUser, 'disable_claude_ai_connectors'>>;

/**
 * Timers table schema.
 * Stores cron timer definitions for periodic worker actions.
 * No foreign key on session_id — timers must survive restarts when sessions may not yet exist.
 */
export interface TimersTable {
  /** Primary key - UUID */
  id: string;
  /** Session ID this timer belongs to */
  session_id: string;
  /** Worker ID this timer targets */
  worker_id: string;
  /** Interval in seconds between executions */
  interval_seconds: number;
  /** Action to perform on each tick */
  action: string;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Multiplier applied to the wait after each fire (1 = fixed interval) */
  backoff_factor: number;
  /** Upper bound in seconds for the stretched wait */
  max_interval_seconds: number;
  /** One-shot timer's fire time (UTC ISO 8601 with Z). NULL = a repeating timer; then `interval_seconds` is read. */
  fire_at: string | null;
}

/** Timer row as returned from SELECT queries */
export type TimerRow = Selectable<TimersTable>;
/** Timer data for INSERT queries */
export type NewTimer = Insertable<TimersTable>;

/**
 * Conditional wakeups table schema (v60). Rows are deleted with their session
 * (`ON DELETE CASCADE`); `condition_script` may contain a secret and is never logged.
 */
export interface ConditionalWakeupsTable {
  id: string;
  session_id: string;
  worker_id: string;
  interval_seconds: number;
  condition_script: string;
  on_true_message: string;
  /** NULL: no timeout */
  timeout_seconds: number | null;
  on_timeout_message: string | null;
  /** ISO 8601 UTC; set while running */
  timeout_deadline_at: string | null;
  /** Set while the session is paused */
  timeout_remaining_ms: number | null;
  /** OS user frozen at creation; NULL: no elevation */
  request_username: string | null;
  created_at: string;
}

/** Conditional wakeup row as returned from SELECT queries */
export type ConditionalWakeupRow = Selectable<ConditionalWakeupsTable>;

/**
 * Message Templates table schema.
 * Stores saved message templates for quick insertion into the message input.
 */
export interface MessageTemplatesTable {
  /** Primary key - UUID */
  id: string;
  /** Display title for the template */
  title: string;
  /** Template content text */
  content: string;
  /** Sort order for display (lower = first) */
  sort_order: number;
  /** Creation timestamp as ISO 8601 string (has DEFAULT) */
  created_at: Generated<string>;
  /** Last update timestamp as ISO 8601 string (has DEFAULT) */
  updated_at: Generated<string>;
}

/** Message template row as returned from SELECT queries */
export type MessageTemplateRow = Selectable<MessageTemplatesTable>;
/** Message template data for INSERT queries */
export type NewMessageTemplate = Insertable<MessageTemplatesTable>;
/** Message template data for UPDATE queries */
export type MessageTemplateUpdate = Updateable<MessageTemplatesTable>;

/**
 * Artifacts table schema (HTML Artifacts phase 1).
 * Stores metadata for user-uploaded HTML artifacts; the HTML bytes
 * themselves live on disk at `<AGENT_CONSOLE_HOME>/artifacts/<user_id>/<id>.html`
 * (see `lib/artifact-storage.ts`), not in this table.
 * See docs/design/html-artifacts.md §5.1.
 */
export interface ArtifactsTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to users.id (owner) */
  user_id: string;
  /** Display title, resolved per docs/design/html-artifacts.md §5.3 */
  title: string;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Size of the stored HTML file in bytes (rewritten on update) */
  size_bytes: number;
  /**
   * Time of the latest in-place content update as ISO 8601 string. `null`
   * means never updated; stays `null` on create (docs/design/html-artifacts.md
   * section 5.4).
   */
  updated_at: string | null;
  /**
   * Provenance only -- the session that created this artifact. Nullable,
   * and NEVER used for lookup: an artifact outlives its source session.
   */
  source_session_id: string | null;
}

/** Artifact row as returned from SELECT queries */
export type ArtifactRow = Selectable<ArtifactsTable>;
/** Artifact data for INSERT queries */
export type NewArtifact = Insertable<ArtifactsTable>;

/**
 * User notification cursor table (Notification Center, docs/design/notification-center.md §5).
 * One row per user; `last_seen_at` is a high-water mark, not per-item state (N2).
 */
export interface UserNotificationCursorTable {
  /** Primary key — foreign key reference to users.id (owner) */
  user_id: string;
  /** ISO 8601 timestamp of the newest notification the user has seen */
  last_seen_at: string;
}

/** User notification cursor row as returned from SELECT queries */
export type UserNotificationCursorRow = Selectable<UserNotificationCursorTable>;
/** User notification cursor data for INSERT queries */
export type NewUserNotificationCursor = Insertable<UserNotificationCursorTable>;

/**
 * Bookmarks table schema.
 * Stores user-registered bookmarks: an arbitrary URL plus optional title,
 * scoped by owner. Unlike `artifacts`, bookmarks have no file-storage
 * component -- everything lives in this table.
 */
export interface BookmarksTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to users.id (owner) */
  user_id: string;
  /**
   * Provenance only -- the session that created this bookmark. Nullable,
   * and NEVER used for authorization: a bookmark outlives its source
   * session (no cascade delete on session removal).
   */
  source_session_id: string | null;
  /** The bookmarked URL. Scheme-allowlisted (http:/https: only) at write time. */
  url: string;
  /** Optional display title; null displays the URL client-side. */
  title: string | null;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /**
   * Provenance: `'user'` (registered through the sidebar form) or `'agent'`
   * (registered via an MCP tool call). NOT NULL DEFAULT 'user' (migration
   * v34) -- every pre-migration row was, definitionally, human-registered.
   * Provenance only, not an authorization scope (see
   * `docs/design/session-bookmarks.md` §4.1). `Generated<>` (not a plain
   * union, mirroring `recovery_state` above) since the SQL DEFAULT makes
   * this column insert-optional; the underlying storage is still plain
   * TEXT, so `mappers.ts`'s `toBookmark` still validates at runtime.
   */
  origin: Generated<'user' | 'agent'>;
}

/** Bookmark row as returned from SELECT queries */
export type BookmarkRow = Selectable<BookmarksTable>;
/** Bookmark data for INSERT queries */
export type NewBookmark = Insertable<BookmarksTable>;

/**
 * Todos table schema (migration v50; docs/design/human-todo-list.md).
 * No foreign keys: a row outlives its session. `kind`, `scope` and `status`
 * are plain TEXT guarded by CHECK constraints; `mappers.ts`'s `toTodo`
 * narrows them at runtime.
 */
export interface TodosTable {
  /** Primary key - UUID */
  id: string;
  kind: string;
  scope: string;
  title: string;
  body: string;
  /** The item's session: required for scope 'session' and for an agent creator; provenance otherwise. */
  session_id: string | null;
  /** Agent creator (the resolution notification's target). Exactly one of this and created_user_id is set. */
  created_worker_id: string | null;
  /** Human creator. */
  created_user_id: string | null;
  /** Null means anyone on the team. */
  assignee_user_id: string | null;
  /** NOT NULL DEFAULT 'open'; insert-optional. */
  status: Generated<string>;
  resolution_text: string | null;
  resolved_by_user_id: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  /** Agent worker that recorded a human's statement; NULL when a human resolved the item in the UI. Added by migration v51. */
  resolved_by_worker_id: string | null;
}

/** Todo row as returned from SELECT queries */
export type TodoRow = Selectable<TodosTable>;
/**
 * A todo row read together with its derived comment count (a correlated
 * subquery on `todo_comments`; not a stored column). Every read that returns a
 * `Todo` selects this shape.
 */
export type TodoRowWithCommentCount = TodoRow & { comment_count: number };
/** Todo data for INSERT queries */
export type NewTodo = Insertable<TodosTable>;
/** Todo data for UPDATE queries */
export type TodoUpdate = Updateable<TodosTable>;

/**
 * Todo comments table (migration v52; docs/design/human-todo-list.md).
 * Words left on an item by a human (`actor_user_id`) or by an agent of the
 * item's session (`actor_worker_id`); exactly one actor is set (CHECK). The
 * FK cascades: a comment is deleted with its item.
 */
export interface TodoCommentsTable {
  /** Primary key - UUID */
  id: string;
  todo_id: string;
  actor_user_id: string | null;
  actor_worker_id: string | null;
  text: string;
  created_at: string;
}

/**
 * Todo moves table (migration v52). One row per change of an item's session.
 * `statement` is the human's quoted instruction when an agent moved the item
 * on it (NULL when none was given); `attributed_user_id` is whose words they
 * are and is set only with a statement (CHECK).
 */
export interface TodoMovesTable {
  /** Primary key - UUID */
  id: string;
  todo_id: string;
  actor_user_id: string | null;
  actor_worker_id: string | null;
  /** NULL when the item had no session before the move. */
  from_session_id: string | null;
  to_session_id: string;
  statement: string | null;
  attributed_user_id: string | null;
  created_at: string;
}

/**
 * One row of the merged activity timeline (the UNION ALL of `todo_comments`
 * and `todo_moves` in `SqliteTodoRepository.listActivities`). NOT a
 * `Database` table: it exists only as a read projection, nullable wherever the
 * OTHER branch pads with NULL. `mappers.ts`'s `toTodoActivity` narrows it into
 * the `TodoActivity` variants.
 */
export interface TodoActivityRow {
  id: string;
  todo_id: string;
  kind: 'comment' | 'moved';
  actor_user_id: string | null;
  actor_worker_id: string | null;
  /** Set on a comment row; NULL-padded on a move row. */
  text: string | null;
  from_session_id: string | null;
  /** Set on a move row; NULL-padded on a comment row. */
  to_session_id: string | null;
  statement: string | null;
  attributed_user_id: string | null;
  created_at: string;
}

/**
 * Repository-orchestrator-session designation table (migration v41;
 * see docs/design/shared-orchestrator-session.md, "Designation in multi-user"). A repository's Orchestrator designation is a SET of sessions, not
 * a single nullable pointer -- the v40 single-session column this table
 * replaced (`repositories.orchestrator_session_id`) was later dropped by
 * a table-rebuild migration -- so this table carries one row per
 * (repository, session) designation pair. Composite primary key on
 * `(repository_id, session_id)`; both foreign keys `ON DELETE CASCADE` so a
 * deleted repository or a deleted session removes its designation rows
 * automatically, with no application code path to get wrong.
 */
export interface RepositoryOrchestratorSessionsTable {
  /** Foreign key to repositories.id. ON DELETE CASCADE. Part of the composite primary key. */
  repository_id: string;
  /** Foreign key to sessions.id. ON DELETE CASCADE. Part of the composite primary key. */
  session_id: string;
  /**
   * Designation timestamp as ISO 8601 string (has DEFAULT); used to order
   * the set deterministically on the wire (`created_at ASC, session_id ASC`).
   */
  created_at: Generated<string>;
}

/** Repository-orchestrator-session designation row as returned from SELECT queries */
export type RepositoryOrchestratorSessionRow = Selectable<RepositoryOrchestratorSessionsTable>;
/** Repository-orchestrator-session designation data for INSERT queries */
export type NewRepositoryOrchestratorSession = Insertable<RepositoryOrchestratorSessionsTable>;

/**
 * MCP server permission table (migration v44; epic #1636 Phase 5 PR-2,
 * docs/design/embedded-agent-sdk-engine.md §4.5's "the approval record").
 * One row per (repository, server name, config hash) key -- a decision is
 * bound to the EXACT `.mcp.json` entry content it was made against, so a
 * changed file content (e.g. a branch swap) is a different hash and
 * therefore not "allowed" even under the same server name. `decided_by`
 * `ON DELETE CASCADE`: a decision with no accountable actor left is not a
 * state worth keeping.
 */
export interface McpServerPermissionsTable {
  /** Primary key - UUID */
  id: string;
  /** Foreign key reference to repositories.id. ON DELETE CASCADE. */
  repository_id: string;
  /** The `.mcp.json` entry's server name (the key the engine discovers by). */
  server_name: string;
  /**
   * Content hash of the normalized `.mcp.json` entry BEFORE any `${VAR}`
   * expansion -- the entry the decision actually binds to. Computed by the
   * engine's discovery loader; the server never recomputes it.
   */
  config_hash: string;
  /** `'allow'` or `'deny'` (CHECK constraint). Verb vocabulary -- distinct
   * from the wire event's past-participle `'allowed'`/`'pending'`/etc. and
   * from `EmbeddedAgentWorker.mcpServers[].decision`'s worker-state
   * vocabulary; a mapping between the two lives at the call site that reads
   * this column, not here. */
  decision: 'allow' | 'deny';
  /** Foreign key reference to users.id -- the actor of the CURRENT decision, either polarity. ON DELETE CASCADE. */
  decided_by: string;
  /**
   * First-decision timestamp (has DB DEFAULT); never updated on a later
   * upsert to the same key. `Generated<>` because the DEFAULT makes this
   * column insert-optional -- the underlying storage is still plain TEXT.
   */
  created_at: Generated<string>;
  /**
   * Timestamp of the CURRENT decision; moves forward on every upsert to the
   * same key. Also `Generated<>` at this type level (the DB DEFAULT makes it
   * insert-optional), but unlike `created_at` the SERVICE always supplies an
   * explicit value on both insert and update -- `Generated<T>` only means
   * "optional to provide", never "the app never provides it". The explicit
   * value is what lets a repeat upsert carry it into the
   * `ON CONFLICT ... DO UPDATE SET` clause and move it forward; relying on
   * the raw SQL DEFAULT here would only ever fire on the initial INSERT
   * branch of an upsert, never on a conflicting UPDATE.
   */
  decided_at: Generated<string>;
}

/** MCP server permission row as returned from SELECT queries */
export type McpServerPermissionRow = Selectable<McpServerPermissionsTable>;
/** MCP server permission data for INSERT queries */
export type NewMcpServerPermission = Insertable<McpServerPermissionsTable>;

/**
 * MCP server permission table keyed by `location_path` (migration v45 --
 * the sibling of `McpServerPermissionsTable` for sessions with no
 * `repositoryId`, i.e. quick sessions). `location_path` is the
 * session's own realpath'd `locationPath`, the same TUI-style
 * `projects[<path>]` key rendered for a session without a repository.
 * Same shape as `McpServerPermissionsTable` otherwise -- see that
 * interface's doc comment for the field-by-field rationale (verb
 * vocabulary, `decided_by` CASCADE, `decided_at` always explicit). There is
 * no FK on `location_path` -- unlike `repository_id`, no table row backs an
 * arbitrary filesystem path.
 */
export interface McpServerPathPermissionsTable {
  /** Primary key - UUID */
  id: string;
  /** The session's own realpath'd `locationPath`. No FK -- see this interface's doc comment. */
  location_path: string;
  /** The `.mcp.json` entry's server name (the key the engine discovers by). */
  server_name: string;
  /**
   * Content hash of the normalized `.mcp.json` entry BEFORE any `${VAR}`
   * expansion -- the entry the decision actually binds to. Computed by the
   * engine's discovery loader; the server never recomputes it.
   */
  config_hash: string;
  /** `'allow'` or `'deny'` (CHECK constraint). Same verb vocabulary as `McpServerPermissionsTable.decision`. */
  decision: 'allow' | 'deny';
  /** Foreign key reference to users.id -- the actor of the CURRENT decision, either polarity. ON DELETE CASCADE. */
  decided_by: string;
  /** First-decision timestamp (has DB DEFAULT); never updated on a later upsert to the same key. */
  created_at: Generated<string>;
  /** Timestamp of the CURRENT decision; moves forward on every upsert to the same key. Always supplied explicitly by the service. */
  decided_at: Generated<string>;
}

/** MCP server path-permission row as returned from SELECT queries */
export type McpServerPathPermissionRow = Selectable<McpServerPathPermissionsTable>;
/** MCP server path-permission data for INSERT queries */
export type NewMcpServerPathPermission = Insertable<McpServerPathPermissionsTable>;

/**
 * Shared-accounts table (migration v47; Release 1 of the shared-accounts
 * design). One row per OS account an operator has registered as a usable
 * shared execution identity -- a SET, distinct from `repositories`'
 * per-repository BINDING to one member of that set
 * (`RepositoriesTable.shared_account_user_id`). Storage only in Release 1:
 * nothing on the session-creation or access-control path reads this table
 * yet (see `migrateToV47`'s doc comment in `connection.ts`).
 */
export interface SharedAccountsTable {
  /** Primary key -- the `users.id` this shared account resolves to. ON DELETE CASCADE. */
  user_id: string;
  /** `users.id` of the user who registered this shared account. ON DELETE SET NULL. */
  created_by: string | null;
  /** Registration timestamp as ISO 8601 string (has DEFAULT). */
  created_at: Generated<string>;
}

/** Shared-account row as returned from SELECT queries */
export type SharedAccountRow = Selectable<SharedAccountsTable>;
/** Shared-account data for INSERT queries */
export type NewSharedAccount = Insertable<SharedAccountsTable>;

/**
 * Deferred Worker Notifications table schema.
 * Notifications addressed to a worker of a paused (or pausing) session, held
 * until resume, when one digest per worker replaces them. See
 * docs/design/session-pause-resume.md.
 */
export interface DeferredWorkerNotificationsTable {
  /** Primary key - UUID */
  id: string;
  /** Owning session (rows cascade with it) */
  session_id: string;
  /** Target worker (rows cascade with it) */
  worker_id: string;
  /** PtyNotificationKind at write time; constrained by the TypeScript type, not by a CHECK */
  kind: string;
  /** Polymorphic provenance (no FK): inbound job id, message file path, process id, digest file path; NULL for todo rows */
  source_id: string | null;
  /** The notification seam's PtyNotificationParams serialised as JSON */
  params_json: string;
  /** Sender session of an inter-session message (set NULL when the sender is deleted) */
  reply_to_session_id: string | null;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
}

/** Deferred worker notification row as returned from SELECT queries */
export type DeferredWorkerNotificationRow = Selectable<DeferredWorkerNotificationsTable>;

/**
 * Inbound Webhook Endpoints table schema.
 * A signed generic webhook receiver bound to one repository. `secret` and
 * `previous_secret` are plaintext (HMAC needs them) and are returned only by the
 * create and rotate responses.
 */
export interface InboundWebhookEndpointsTable {
  /** Primary key - opaque random id, used literally in the receiving URL */
  id: string;
  /** Operator-facing display name */
  label: string;
  /** Repository whose designated Orchestrator sessions receive the messages (rows cascade with it) */
  repository_id: string;
  /** Multi-line operator-authored instruction, stored as-is (a CHECK caps it at 4000 characters) */
  instruction_text: string;
  /** Current signing secret (`whsec_<base64>`) */
  secret: string;
  /** Previous signing secret, valid until `previous_secret_expires_at` */
  previous_secret: string | null;
  /** Expiry of `previous_secret` as ISO 8601 string */
  previous_secret_expires_at: string | null;
  /** Operator-set address a signed reply is posted to; NULL = replies refused (a CHECK caps it at 2048 characters) */
  reply_url: string | null;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Last update timestamp as ISO 8601 string */
  updated_at: string;
}

/** Inbound webhook endpoint row as returned from SELECT queries */
export type InboundWebhookEndpointRow = Selectable<InboundWebhookEndpointsTable>;

/**
 * Inbound Webhook Deliveries table schema: the dedupe ledger keyed by the
 * sender's webhook id (rows cascade with their endpoint, never pruned).
 */
export interface InboundWebhookDeliveriesTable {
  /** Owning endpoint (rows cascade with it) */
  endpoint_id: string;
  /** Sender-assigned delivery id (the `webhook-id` header) */
  webhook_id: string;
  /** Receipt timestamp as ISO 8601 string */
  received_at: string;
}

/**
 * Inbound Webhook Replies table schema: one row per reply an agent sends to the sender of an
 * inbound delivery (rows cascade with their delivery row, never pruned). Holds ids, a body hash and
 * counters; never the reply body.
 */
export interface InboundWebhookRepliesTable {
  /** Primary key - server-minted reply id (`reply_<uuid>`), sent as the `webhook-id` */
  id: string;
  /** Delivery the reply answers (with `webhook_id`; composite foreign key, cascades) */
  endpoint_id: string;
  webhook_id: string;
  /** Session that sent the reply (no foreign key: the row outlives the session) */
  session_id: string;
  /** SHA-256 (hex, 64 characters) of the body's canonical JSON */
  body_sha256: string;
  /** Attempts made so far (has DEFAULT) */
  attempt_count: Generated<number>;
  /** HTTP status of the latest attempt, NULL when there was no response */
  last_status: number | null;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
  /** Latest attempt timestamp as ISO 8601 string */
  last_attempt_at: string | null;
}

/**
 * Bootstrap Bindings table schema: ties a bootstrap-config key to the id of the resource the server
 * created or adopted for it. `resource_id` points at one of three tables depending on `kind`, so
 * there is no foreign key; a binding whose resource is gone is handled when the config is applied.
 */
export interface BootstrapBindingsTable {
  /** Which kind of resource the key names (part of the primary key) */
  kind: 'repository' | 'session' | 'timer';
  /** The key written in the config file (part of the primary key) */
  key: string;
  /** Id of the bound resource (unique per kind) */
  resource_id: string;
  /** Creation timestamp as ISO 8601 string */
  created_at: string;
}

/** Bootstrap binding row as returned from SELECT queries */
export type BootstrapBindingRow = Selectable<BootstrapBindingsTable>;
