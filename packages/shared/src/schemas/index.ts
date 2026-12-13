/**
 * The wire-schema barrel. Every consumer of a schema reaches it through here
 * (`packages/shared/src/index.ts` re-exports this module wholesale), which is
 * why the standing ruling below lives at this file rather than beside any one
 * schema: it governs all of them.
 *
 * **That is also this header's scope limit: only properties true of EVERY
 * schema here belong in it.** A rule about one schema, read from the place
 * that speaks for all of them, is not ignored -- it is obeyed too widely. Put
 * anything narrower beside the schema it governs.
 *
 * # Adding a field to a schema in this directory
 *
 * **These schemas are strict. An unknown field makes the parse FAIL; it is not
 * silently dropped.** That is deliberate. An earlier permissive default let a
 * server-populated field vanish at the wire boundary with no error on either
 * side, and the gap surfaced only during manual QA, hours of cross-layer
 * debugging later. Loud beats invisible.
 *
 * The consequence, which is the part people re-derive: **a client running an
 * older bundle rejects the whole row** when the server sends a schema carrying
 * a field that bundle has never heard of. Not the field — the row.
 *
 * **This is already handled, and the handling is "declare and heal". Do not
 * build per-field compatibility machinery for it.** No optional-tolerant
 * variants, no version-gated parsing, no widening a schema so an old client
 * can limp along. Concretely:
 *
 * - **The ordinary path heals.** Every schema file here feeds a build-time
 *   content hash, so touching one changes the version the server advertises.
 *   The client compares it against its own on every REST response and on the
 *   app socket's first frame, and reloads once — and a reload is a fresh
 *   bootstrap, so the full history is refetched and re-parsed by the new
 *   bundle. Rows dropped before the reload come back.
 * - **The degraded path declares itself.** When a mismatch survives the
 *   reload, the client stops reloading and raises a persistent banner. Rows
 *   may drop there, but they drop inside a state the user has been told
 *   about, and a declared divergence is not a silent one.
 *
 * So the question to ask of a new field is NOT "how do old clients cope with
 * it" — it is answered above, identically for every field. Ask instead whether
 * the field's own semantics are right, and, for an entity that still has a
 * hand-written type beside its schema, whether the two were changed together.
 * Tell the two cases apart by where the type is exported from: a type exported
 * from its schema module as `v.InferOutput` of that schema (Artifact and
 * Bookmark are now such types) has ONE declaration, so adding a field needs no
 * parallel edit; only a type that lives in `types/` beside a schema has a
 * hand-written twin that must be edited in the same change.
 *
 * @see `packages/client/src/lib/schema-version.ts` — the comparison and the
 *   reload guard.
 * @see `packages/server/src/middleware/schema-version-header.ts` and the app
 *   websocket's first frame — the two places the version is advertised.
 * @see `docs/glossary.md` "Schema Version" — the concept and its history.
 */

// Auth schemas
export {
  LoginRequestSchema,
  type LoginRequest,
  ConfigResponseSchema,
  type ConfigResponse,
  MePreferencesSchema,
  type MePreferencesRequest,
  AuthUserSchema,
  type AuthUser,
  CurrentUserResponseSchema,
  type CurrentUserResponse,
  LoginResponseSchema,
  type LoginResponse,
  UpdateUserPreferencesResponseSchema,
  type UpdateUserPreferencesResponse,
} from './auth.js';

// Agent schemas
export {
  // Base schema for client form reuse
  AgentFieldsBaseSchema,
  // Server schemas
  AgentActivityPatternsSchema,
  AgentCapabilitiesSchema,
  AgentDefinitionSchema,
  CreateAgentRequestSchema,
  UpdateAgentRequestSchema,
  // Validation utilities
  isValidRegex,
  isSafeRegex,
  isPromptQuoted,
  hasMalformedPlaceholder,
  // Types
  type CreateAgentRequest,
  type UpdateAgentRequest,
  type AgentActivityPatterns,
  type AgentCapabilities,
  type AgentDefinition,
  AgentResponseSchema,
  type AgentResponse,
  AgentsResponseSchema,
  type AgentsResponse,
} from './agent.js';

// Worker schemas
export {
  CreateWorkerRequestSchema,
  RestartWorkerRequestSchema,
  UpdateEmbeddedAgentWorkerRequestSchema,
  UpdateTerminalAgentWorkerRequestSchema,
  SetMcpServerPermissionsRequestSchema,
  // Internal types for server-side worker creation
  type CreateAgentWorkerParams,
  type CreateTerminalWorkerParams,
  type CreateGitDiffWorkerParams,
  type CreateFileViewerWorkerParams,
  type CreateEmbeddedAgentWorkerParams,
  type CreateWorkerParams,
  // API types
  type CreateWorkerRequest,
  type RestartWorkerRequest,
  type UpdateEmbeddedAgentWorkerRequest,
  type SetMcpServerPermissionsRequest,
  WorkersResponseSchema,
  type WorkersResponse,
  WorkerResponseSchema,
  type WorkerResponse,
} from './worker.js';

// File viewer schemas
export {
  FileTreeEntrySchema,
  FileTreeResponseSchema,
  FileContentResponseSchema,
  FilesChangedMessageSchema,
  WatchUnavailableMessageSchema,
  FileViewerServerMessageSchema,
  type FileViewerServerMessage,
  type FileTreeEntry,
  type FileTreeResponse,
  type FileContentResponse,
} from './file-viewer.js';

// Embedded agent schemas
export {
  // Builtin tool-name constants (single writer -- see the doc comment beside
  // EMBEDDED_AGENT_TOOL_NAMES in embedded-agent.ts for why these live here
  // rather than in types/embedded-agent.ts)
  EMBEDDED_AGENT_TOOL_NAMES,
  DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS,
  EmbeddedAgentProviderSchema,
  EmbeddedAgentDefinitionSchema,
  EmbeddedAgentsListResponseSchema,
  EmbeddedAgentResponseSchema,
  EmbeddedAgentWindowObservationsSchema,
  CreateEmbeddedAgentRequestSchema,
  UpdateEmbeddedAgentRequestSchema,
  EmbeddedAgentCommandSchema,
  EmbeddedAgentEventSchema,
  EmbeddedAgentServerEventSchema,
  EmbeddedAgentStreamEventSchema,
  EmbeddedAgentServerOnlyEventSchema,
  CREDENTIAL_SOURCE_FIELD_MAX_LENGTH,
  CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH,
  ExitReasonSchema,
  type CreateEmbeddedAgentRequest,
  type UpdateEmbeddedAgentRequest,
  type EmbeddedAgentsListResponse,
  type EmbeddedAgentResponse,
} from './embedded-agent.js';

// Job schemas
export {
  JobSchema,
  JobsResponseSchema,
  JobStatsSchema,
  type JobWire,
  type JobsResponseWire,
  type JobStatsWire,
} from './job.js';

// Session schemas
export {
  CreateWorktreeSessionRequestSchema,
  CreateQuickSessionRequestSchema,
  CreateSessionRequestSchema,
  UpdateSessionRequestSchema,
  UpdateSessionMemoRequestSchema,
  DeleteSessionRequestSchema,
  SessionResponseSchema,
  PauseSessionResponseSchema,
  RestartAllAgentsResponseSchema,
  OrchestratorDesignationResponseSchema,
  ClearOrchestratorDesignationResponseSchema,
  UpdateSessionResponseSchema,
  SessionsValidationResponseSchema,
  SessionMemoResponseSchema,
  RestoreInfoMessageSchema,
  branchNamePattern,
  branchNameErrorMessage,
  type CreateWorktreeSessionRequest,
  type CreateQuickSessionRequest,
  type CreateSessionRequest,
  type UpdateSessionRequest,
  type UpdateSessionMemoRequest,
  type DeleteSessionRequest,
  type SessionResponse,
  type PauseSessionResponse,
  type RestartAllAgentsResponse,
  type OrchestratorDesignationResponse,
  type ClearOrchestratorDesignationResponse,
  type UpdateSessionResponse,
  type SessionMemoResponse,
} from './session.js';

// Repository schemas
export {
  CreateRepositoryRequestSchema,
  CloneRepositoryRequestSchema,
  CloneRepositoryResponseSchema,
  GenerateRepositoryDescriptionResponseSchema,
  WorktreeAcceptedResponseSchema,
  WorktreeDeletionAcceptedResponseSchema,
  type WorktreeAcceptedResponse,
  type WorktreeDeletionAcceptedResponse,
  CLONE_JOB_STATUS,
  CLONE_ERROR_CODES,
  CreateWorktreePromptRequestSchema,
  CreateWorktreeCustomRequestSchema,
  CreateWorktreeExistingRequestSchema,
  CreateWorktreeRequestSchema,
  DeleteWorktreeRequestSchema,
  DeleteRepositoryRequestSchema,
  PullWorktreeRequestSchema,
  UpdateRepositoryRequestSchema,
  RepositoryDisplayNameSchema,
  REPOSITORY_DISPLAY_NAME_MAX_LENGTH,
  FetchGitHubIssueRequestSchema,
  GitHubIssueSummarySchema,
  RefreshDefaultBranchResponseSchema,
  RemoteBranchStatusSchema,
  type CreateRepositoryRequest,
  type CloneRepositoryRequest,
  type CloneRepositoryResponse,
  type CloneJobStatus,
  CloneJobStatusResponseSchema,
  type CloneJobStatusResponse,
  type CloneJobError,
  type CloneErrorCode,
  type CreateWorktreePromptRequest,
  type CreateWorktreeCustomRequest,
  type CreateWorktreeExistingRequest,
  type CreateWorktreeRequest,
  type DeleteWorktreeRequest,
  type DeleteRepositoryRequest,
  type PullWorktreeRequest,
  type UpdateRepositoryRequest,
  type FetchGitHubIssueRequest,
  type GitHubIssueSummary,
  type RefreshDefaultBranchResponse,
  type RemoteBranchStatus,
  type GenerateRepositoryDescriptionResponse,
  RepositoryResponseSchema,
  RepositoryPathStatusSchema,
  WorktreesResponseSchema,
  BranchesResponseSchema,
  RepositoriesResponseSchema,
  CommitInfoSchema,
  BranchCommitsResponseSchema,
  GitHubIssueResponseSchema,
  SessionPrLinkResponseSchema,
  type RepositoriesResponse,
  type CommitInfo,
  type BranchCommitsResponse,
  type GitHubIssueResponse,
  type SessionPrLinkResponse,
  type RepositoryResponse,
  type RepositoryPathStatus,
  type WorktreesResponse,
  type BranchesResponse,
} from './repository.js';

// Shared-account schemas
export {
  RegisterSharedAccountRequestSchema,
  SharedAccountSummarySchema,
  ListSharedAccountsResponseSchema,
  RegisterSharedAccountResponseSchema,
  type RegisterSharedAccountResponse,
  type RegisterSharedAccountRequest,
  type SharedAccountSummary,
  type ListSharedAccountsResponse,
} from './shared-account.js';

// App server message schema
export {
  AppServerMessageSchema,
  SchemaVersionMessageSchema,
  WorkerBaseSchema,
  AgentWorkerSchema,
  TerminalWorkerSchema,
  GitDiffWorkerSchema,
  FileViewerWorkerSchema,
  EmbeddedAgentWorkerSchema,
  WorkerSchema,
  PrepareForConversionSchema,
  SessionBaseSchema,
  WorktreeSessionSchema,
  QuickSessionSchema,
  SessionSchema,
  WorkerActivityInfoSchema,
  RepositorySchema,
  HookCommandResultSchema,
  WorktreeSchema,
  WorktreeCreationCompletedSchema,
  WorktreeCreationFailedSchema,
  type AppServerMessage,
  // Entity types derived from the schemas above (v.InferOutput): the schema
  // is the single writer, there are no hand-written twins.
  type WorkerBase,
  type AgentWorker,
  type TerminalWorker,
  type GitDiffWorker,
  type FileViewerWorker,
  type EmbeddedAgentWorker,
  type Worker,
  type PrepareForConversion,
  type PrepareForConversionResponse,
  type SessionBase,
  type WorktreeSession,
  type QuickSession,
  type Session,
  type PausedSession,
  type RunningSession,
  type CreateSessionResponse,
  type CreateWorkerResponse,
  type WorkerActivityInfo,
  type Repository,
  type WorktreeCreationCompletedPayload,
  type WorktreeCreationFailedPayload,
} from './app-server-message.js';

// System schemas
export {
  SystemOpenRequestSchema,
  SystemOpenVSCodeRequestSchema,
  SystemHealthResponseSchema,
  type SystemOpenRequest,
  type SystemOpenVSCodeRequest,
  type SystemHealthResponse,
} from './system.js';

// Message schemas
export {
  SendWorkerMessageRequestSchema,
  type SendWorkerMessageRequest,
  WorkerMessageSchema,
  type WorkerMessage,
  SendWorkerMessageResponseSchema,
  type SendWorkerMessageResponse,
} from './message.js';

// Notification schemas
export {
  RepositorySlackIntegrationInputSchema,
  RepositorySlackIntegrationSchema,
  NotificationStatusResponseSchema,
  type RepositorySlackIntegration,
  type RepositorySlackIntegrationInput,
  type NotificationStatus,
} from './notification.js';

// Review queue schemas
export {
  AnnotationSummarySchema,
  ReviewQueueItemSchema,
  ReviewQueueGroupSchema,
  ReviewQueueResponseSchema,
  ReviewCommentSchema,
  ReviewStatusResponseSchema,
  type ReviewStatusResponse,
} from './review-queue.js';

// Message template schemas
export {
  CreateMessageTemplateRequestSchema,
  UpdateMessageTemplateRequestSchema,
  ReorderMessageTemplatesRequestSchema,
  type CreateMessageTemplateRequest,
  type UpdateMessageTemplateRequest,
  type ReorderMessageTemplatesRequest,
  MessageTemplateSchema,
  type MessageTemplate,
  MessageTemplatesResponseSchema,
  type MessageTemplatesResponse,
  MessageTemplateResponseSchema,
  type MessageTemplateResponse,
  SuccessResponseSchema,
  type SuccessResponse,
} from './message-template.js';

// Skill schemas
export {
  SkillDefinitionSchema,
  type SkillDefinition,
  SkillsResponseSchema,
  type SkillsResponse,
} from './skill.js';

// Artifact schemas
export {
  ArtifactSchema,
  type Artifact,
  ArtifactsListResponseSchema,
  type ArtifactsListResponse,
} from './artifact.js';

// Bookmark schemas
export {
  BookmarkSchema,
  type Bookmark,
  BookmarksListResponseSchema,
  type BookmarksListResponse,
  CreateBookmarkRequestSchema,
  type CreateBookmarkRequest,
  ALLOWED_BOOKMARK_URL_SCHEMES,
} from './bookmark.js';

// Todo schemas
export {
  TodoSchema,
  type Todo,
  TodoCreatorSchema,
  type TodoCreator,
  TodosListResponseSchema,
  type TodosListResponse,
  TodoResponseSchema,
  type TodoResponse,
  TodoActivityActorSchema,
  type TodoActivityActor,
  TodoCommentActivitySchema,
  type TodoCommentActivity,
  TodoMoveActivitySchema,
  type TodoMoveActivity,
  TodoActivitySchema,
  type TodoActivity,
  TodoDetailResponseSchema,
  type TodoDetailResponse,
  MAX_TODO_COMMENT_LENGTH,
  CommentTodoRequestSchema,
  type CommentTodoRequest,
  CreateTodoRequestSchema,
  type CreateTodoRequest,
  UpdateTodoRequestSchema,
  type UpdateTodoRequest,
  ResolveTodoRequestSchema,
  type ResolveTodoRequest,
} from './todo.js';

// Inbound webhook endpoint schemas
export {
  CreateInboundWebhookEndpointRequestSchema,
  type CreateInboundWebhookEndpointRequest,
  UpdateInboundWebhookEndpointRequestSchema,
  type UpdateInboundWebhookEndpointRequest,
  InboundWebhookSecretSchema,
  InboundWebhookReplyUrlSchema,
  RotateInboundWebhookSecretRequestSchema,
  type RotateInboundWebhookSecretRequest,
  InboundWebhookEndpointSchema,
  type InboundWebhookEndpoint,
  InboundWebhookEndpointsListResponseSchema,
  type InboundWebhookEndpointsListResponse,
  InboundWebhookEndpointResponseSchema,
  type InboundWebhookEndpointResponse,
  InboundWebhookEndpointWithSecretResponseSchema,
  type InboundWebhookEndpointWithSecretResponse,
} from './inbound-webhook-endpoint.js';

// User directory schemas
export {
  DirectoryUserSchema,
  UsersListResponseSchema,
  type UsersListResponse,
} from './user.js';

// Notification center schemas
export {
  NotificationItemSchema,
  NotificationsResponseSchema,
  NotificationsSeenRequestSchema,
  NotificationsSeenResponseSchema,
  type NotificationItem,
  type NotificationsResponse,
  type NotificationsSeenRequest,
  type NotificationsSeenResponse,
} from './notification-item.js';
