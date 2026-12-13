import type {
  Session,
  Repository,
  WorktreesResponse,
  CreateWorktreeRequest,
  CreateWorkerRequest,
  CreateSessionRequest,
  CreateRepositoryRequest,
  CreateAgentRequest,
  UpdateAgentRequest,
  CreateEmbeddedAgentRequest,
  UpdateEmbeddedAgentRequest,
  SessionsValidationResponse,
  JobStatus,
  JobType,
  RefreshDefaultBranchResponse,
  RemoteBranchStatus,
  UpdateRepositoryRequest,
  GenerateRepositoryDescriptionResponse,
  CloneRepositoryRequest,
  CloneRepositoryResponse,
  ConfigResponse,
  LoginRequest,
  CurrentUserResponse,
  UserPreferences,
  Artifact,
  Bookmark,
  Todo,
  TodoDetailResponse,
  TodoStatus,
  TodoScope,
  CreateTodoRequest,
  UpdateTodoRequest,
  UsersListResponse,
  SetMcpServerPermissionsRequest,
  ListSharedAccountsResponse,
  FileTreeResponse,
  FileContentResponse,
  PrepareForConversionResponse,
} from '@agent-console/shared';
import {
  ArtifactsListResponseSchema,
  ConfigResponseSchema,
  RefreshDefaultBranchResponseSchema,
  WorkersResponseSchema,
  RepositoryResponseSchema,
  WorktreesResponseSchema,
  BranchesResponseSchema,
  AgentResponseSchema,
  SessionResponseSchema,
  PauseSessionResponseSchema,
  RepositoriesResponseSchema,
  BranchCommitsResponseSchema,
  GitHubIssueResponseSchema,
  AgentsResponseSchema,
  SessionPrLinkResponseSchema,
  RemoteBranchStatusSchema,
  CloneJobStatusResponseSchema,
  SessionsValidationResponseSchema,
  SessionMemoResponseSchema,
  RepositorySlackIntegrationSchema,
  NotificationStatusResponseSchema,
  ReviewQueueResponseSchema,
  MessageTemplatesResponseSchema,
  SkillsResponseSchema,
  CurrentUserResponseSchema,
  NotificationsResponseSchema,
  NotificationsSeenResponseSchema,
  BookmarksListResponseSchema,
  BookmarkSchema,
  TodosListResponseSchema,
  TodoResponseSchema,
  TodoDetailResponseSchema,
  UsersListResponseSchema,
  ListSharedAccountsResponseSchema,
  InboundWebhookEndpointsListResponseSchema,
  InboundWebhookEndpointResponseSchema,
  InboundWebhookEndpointWithSecretResponseSchema,
  WorkerResponseSchema,
  RestartAllAgentsResponseSchema,
  OrchestratorDesignationResponseSchema,
  ClearOrchestratorDesignationResponseSchema,
  UpdateSessionResponseSchema,
  EmbeddedAgentsListResponseSchema,
  EmbeddedAgentResponseSchema,
  JobSchema,
  JobsResponseSchema,
  JobStatsSchema,
  SystemHealthResponseSchema,
  CloneRepositoryResponseSchema,
  WorktreeAcceptedResponseSchema,
  WorktreeDeletionAcceptedResponseSchema,
  GenerateRepositoryDescriptionResponseSchema,
  SendWorkerMessageResponseSchema,
  LoginResponseSchema,
  UpdateUserPreferencesResponseSchema,
  ReviewCommentSchema,
  ReviewStatusResponseSchema,
  MessageTemplateResponseSchema,
  SuccessResponseSchema,
  RegisterSharedAccountResponseSchema,
  FileTreeResponseSchema,
  FileContentResponseSchema,
} from '@agent-console/shared';
import type {
  WorkersResponse,
  RepositoryResponse,
  BranchesResponse,
  RepositoriesResponse,
  BranchCommitsResponse,
  GitHubIssueResponse,
  AgentsResponse,
  SessionPrLinkResponse,
  CloneJobStatusResponse,
  SessionMemoResponse,
  ReviewQueueGroup,
  NotificationStatus,
  RepositorySlackIntegration,
  AgentResponse,
  SkillsResponse,
  MessageTemplatesResponse,
  SessionResponse,
  WorkerResponse,
  RestartAllAgentsResponse,
  OrchestratorDesignationResponse,
  ClearOrchestratorDesignationResponse,
  UpdateSessionRequest,
  UpdateSessionResponse,
  EmbeddedAgentsListResponse,
  EmbeddedAgentResponse,
  JobWire,
  JobsResponseWire,
  JobStatsWire,
  SystemHealthResponse,
  WorktreeAcceptedResponse,
  WorktreeDeletionAcceptedResponse,
  SendWorkerMessageResponse,
  NotificationsResponse,
  NotificationsSeenResponse,
  LoginResponse,
  UpdateUserPreferencesResponse,
  ReviewStatusResponse,
  MessageTemplateResponse,
  SuccessResponse,
  RegisterSharedAccountResponse,
  PauseSessionResponse,
  ConditionalWakeupInfo,
  CreateInboundWebhookEndpointRequest,
  UpdateInboundWebhookEndpointRequest,
  InboundWebhookEndpointsListResponse,
  InboundWebhookEndpointResponse,
  InboundWebhookEndpointWithSecretResponse,
} from '@agent-console/shared';
import * as v from 'valibot';

// Kept importable from here: the repository edit form types its optimistic cache update with it.
export type { RepositoryResponse } from '@agent-console/shared';

export type { ConfigResponse } from '@agent-console/shared';
export type { SharedAccountSummary } from '@agent-console/shared';
/** Alias kept local to this file's `fetchX -> XResponse` naming convention. */
export type SharedAccountsResponse = ListSharedAccountsResponse;
import { api } from './api-client';
import { getVSCodeOpenMode, getVSCodeRemoteHost } from './capabilities';
import { buildVSCodeRemoteUrl } from './vscode-url';
import { getUserAccessibleHost } from './user-accessible-host';

// Base URL kept only for the wildcard worktree delete endpoint which Hono RPC doesn't handle well
const API_BASE = '/api';

/**
 * Error thrown by failed API responses. Preserves HTTP status and the
 * machine-readable `code` field from the response body so callers can
 * branch on error kind (e.g., `session_orphaned`) without string matching.
 */
export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** A 409 of the convert-to-shared endpoint that reports the state the session was left in. */
export class ConversionFailedError extends ApiError {
  /**
   * `false` means the session is paused. `undefined` means the server did not
   * say; a conflict raised before the session was paused carries no value.
   */
  public readonly runningAsPreviousOwner: boolean | undefined;

  constructor(message: string, status: number, code: string, runningAsPreviousOwner: boolean | undefined) {
    super(message, status, code);
    this.name = 'ConversionFailedError';
    this.runningAsPreviousOwner = runningAsPreviousOwner;
  }
}

/**
 * Extract an error message from a failed API response and throw.
 * Attempts to parse JSON with `error` or `message` fields;
 * falls back to `fallbackMessage` combined with the HTTP status text.
 * Preserves the response `status` and body `code` on the thrown `ApiError`.
 */
async function handleApiError(res: Response, fallbackMessage: string): Promise<never> {
  const body = await res.json().catch(() => null) as { error?: string; message?: string; code?: string } | null;
  const serverMessage = (body?.error?.trim() || body?.message?.trim() || undefined);
  const message = serverMessage ?? (res.statusText ? `${fallbackMessage}: ${res.statusText}` : fallbackMessage);
  throw new ApiError(message, res.status, body?.code);
}

export async function fetchConfig(): Promise<ConfigResponse> {
  const res = await api.config.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch config');
  }
  return v.parse(ConfigResponseSchema, await res.json());
}

export async function createSession(
  request: CreateSessionRequest
): Promise<SessionResponse> {
  const res = await api.sessions.$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create session');
  }
  return v.parse(SessionResponseSchema, await res.json());
}

export async function getSession(sessionId: string): Promise<Session | null> {
  try {
    const res = await api.sessions[':id'].$get({ param: { id: sessionId } });
    if (res.status === 404) {
      return null;
    }
    // 500/502/503/504 likely means server is down (Vite proxy returns 500 when backend is unavailable)
    if (res.status >= 500) {
      throw new ServerUnavailableError();
    }
    if (!res.ok) {
      await handleApiError(res, 'Failed to get session');
    }
    const data = v.parse(SessionResponseSchema, await res.json());
    return data.session;
  } catch (error) {
    // Network error - server is likely down
    // TypeError is thrown when fetch fails due to network issues
    if (error instanceof TypeError) {
      throw new ServerUnavailableError();
    }
    throw error;
  }
}

export class ServerUnavailableError extends Error {
  constructor() {
    super('Server is unavailable');
    this.name = 'ServerUnavailableError';
  }
}

export async function fetchWorkers(sessionId: string): Promise<WorkersResponse> {
  const res = await api.sessions[':sessionId'].workers.$get({ param: { sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch workers');
  }
  return v.parse(WorkersResponseSchema, await res.json());
}

export async function createWorker(
  sessionId: string,
  request: CreateWorkerRequest & { continueConversation?: boolean }
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers.$post({
    param: { sessionId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * Manual fetch for the two file viewer routes: they read `?path=` straight
 * from the request without a validator, so the Hono RPC client has no typed
 * `query` for them. The body is parsed by the shared schemas instead.
 */
function fileViewerUrl(sessionId: string, workerId: string, route: 'tree' | 'content', path: string): string {
  const query = new URLSearchParams({ path });
  return `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/workers/${encodeURIComponent(workerId)}/files/${route}?${query}`;
}

/**
 * List one directory level of a file-viewer worker's session directory.
 * `path` is relative to the session location; '' is the root. A failure
 * surfaces the route's own message (e.g. a symlink that leaves the working
 * directory).
 */
export async function fetchFileTree(
  sessionId: string,
  workerId: string,
  path: string
): Promise<FileTreeResponse> {
  const res = await fetch(fileViewerUrl(sessionId, workerId, 'tree', path));
  if (!res.ok) {
    await handleApiError(res, 'Failed to list directory');
  }
  return v.parse(FileTreeResponseSchema, await res.json());
}

/** Read one file of a file-viewer worker's session directory (first 1 MiB at most). */
export async function fetchFileContent(
  sessionId: string,
  workerId: string,
  path: string
): Promise<FileContentResponse> {
  const res = await fetch(fileViewerUrl(sessionId, workerId, 'content', path));
  if (!res.ok) {
    await handleApiError(res, 'Failed to read file');
  }
  return v.parse(FileContentResponseSchema, await res.json());
}

export async function deleteWorker(sessionId: string, workerId: string): Promise<void> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].$delete({
    param: { sessionId, workerId },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete worker');
  }
}

export async function restartAgentWorker(
  sessionId: string,
  workerId: string,
  continueConversation: boolean = false,
  agentId?: string,
  branch?: string
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].restart.$post({
    param: { sessionId, workerId },
    json: { continueConversation, ...(agentId ? { agentId } : {}), ...(branch ? { branch } : {}) },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to restart worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * Cross-type restart (#1171): converts a PTY `agent` worker into an
 * `embedded-agent` worker IN PLACE (same workerId), tearing down the PTY and
 * activating a real embedded-agent subprocess. Distinct from
 * `restartAgentWorker` because the wire shape is a separate union member
 * (`EmbeddedRestartSchema`, `packages/shared/src/schemas/worker.ts`) that
 * structurally has no `continueConversation` / `agentId` field -- there is no
 * PTY conversation to continue across kinds.
 */
export async function restartWorkerAsEmbeddedAgent(
  sessionId: string,
  workerId: string,
  embeddedAgentId: string,
  branch?: string
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].restart.$post({
    param: { sessionId, workerId },
    json: { embeddedAgentId, ...(branch ? { branch } : {}) },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to restart worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * A model override change couples with its context-window declaration
 * (agent-surface.md Ruling 4): a window declared for a model this request
 * does not itself set would silently apply to whatever model happens to be
 * in effect, so the pairing is structural here, not just enforced by the
 * runtime schema. Clearing the model (`model: null`) clears the window by
 * construction -- the `contextWindowTokens` key cannot even be written in
 * that branch, matching the wire schema's rejection of a window declared
 * without a model.
 */
export type EmbeddedAgentModelOverrideUpdate =
  | { model: string; contextWindowTokens: number | null }
  | { model: null };

/**
 * The full set of shapes `PATCH /api/sessions/:sessionId/workers/:workerId`
 * accepts for an embedded-agent worker: the pre-existing compaction toggle,
 * a model override change (always carrying its window per
 * `EmbeddedAgentModelOverrideUpdate` above), or a reasoning-effort-only
 * change. `reasoningEffort` rides alongside a model change as an optional
 * field rather than a fourth union member, since the "Apply" control always
 * sends both together.
 */
export type UpdateEmbeddedAgentWorkerBody =
  | { autoCompaction: boolean }
  | (EmbeddedAgentModelOverrideUpdate & { reasoningEffort?: string | null })
  | { reasoningEffort: string | null };

/**
 * Compaction: set an embedded-agent worker's auto-compaction toggle. Also
 * the write path for the mid-run model / reasoning-effort / context-window
 * override control (agent-surface.md Phase 3) -- see
 * `UpdateEmbeddedAgentWorkerBody` above for the accepted shapes.
 *
 * The server is the source of truth -- the updated worker comes back in the
 * response and the change is also broadcast as a session update, so callers
 * follow the server's value rather than assuming their optimistic one stuck.
 */
export async function updateEmbeddedAgentWorker(
  sessionId: string,
  workerId: string,
  update: UpdateEmbeddedAgentWorkerBody
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].$patch({
    param: { sessionId, workerId },
    json: update,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * Change a terminal agent worker's stored parameter override, used from its
 * next spawn. A field left out is kept; `null` clears it.
 */
export async function updateTerminalAgentWorker(
  sessionId: string,
  workerId: string,
  update: { model?: string | null; reasoningEffort?: string | null }
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].$patch({
    param: { sessionId, workerId },
    json: update,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * Rename a worker (any type). The server is the source of truth -- it trims
 * and validates the name, and the rename reaches every client through the
 * session-updated broadcast, so callers do not apply the new name locally.
 */
export async function renameWorker(
  sessionId: string,
  workerId: string,
  name: string
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId'].name.$patch({
    param: { sessionId, workerId },
    json: { name },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to rename worker');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

/**
 * Record an MCP server permission decision for a `claude-sdk` embedded-agent
 * worker (epic #1636 Phase 5 PR-3b). The server is the source of truth --
 * the updated worker comes back in the response and the change is also
 * broadcast as a session update, so callers follow the server's `mcpServers`
 * value rather than applying an optimistic flip locally.
 */
export async function setMcpServerPermissions(
  sessionId: string,
  workerId: string,
  body: SetMcpServerPermissionsRequest,
): Promise<WorkerResponse> {
  const res = await api.sessions[':sessionId'].workers[':workerId']['mcp-permissions'].$post({
    param: { sessionId, workerId },
    json: body,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to record the MCP server decision');
  }
  return v.parse(WorkerResponseSchema, await res.json());
}

export async function restartAllAgentWorkers(): Promise<RestartAllAgentsResponse> {
  const res = await api.sessions['restart-all-agents'].$post();
  if (!res.ok) {
    await handleApiError(res, 'Failed to restart all agents');
  }
  return v.parse(RestartAllAgentsResponseSchema, await res.json());
}

export async function deleteSession(sessionId: string): Promise<void> {
  const res = await api.sessions[':id'].$delete({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete session');
  }
}

/**
 * Pause a worktree session.
 * Kills PTY processes but preserves session data in database for later resume.
 * Only available for worktree sessions.
 */
export async function pauseSession(sessionId: string): Promise<PauseSessionResponse> {
  const res = await api.sessions[':id'].pause.$post({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to pause session');
  }
  return v.parse(PauseSessionResponseSchema, await res.json());
}

/** Facts every convert-to-shared outcome reports. */
interface ConvertToSharedReport {
  /** Conditional wakeups cancelled by the conversion; never recreated, not even by a revert. */
  cancelledWakeups: ConditionalWakeupInfo[];
  movedArtifactIds: string[];
  movedBookmarkIds: string[];
  handoffWorkerId: string | null;
}

/**
 * Body of the convert-to-shared endpoint. Defined here (not in packages/shared)
 * because it is a result the server returns for this one action, not a wire
 * message that is broadcast. `converted*` come with HTTP 200; the `rolled-back*`
 * and `rollback-failed` outcomes come with HTTP 500 and are returned, not thrown,
 * so the caller can say what state the session was left in.
 */
export type ConvertToSharedResponse =
  | ({ outcome: 'converted'; session: Session } & ConvertToSharedReport)
  | ({ outcome: 'converted-handoff-pending'; session: Session; message: string } & ConvertToSharedReport)
  | ({ outcome: 'rolled-back'; session: Session; message: string } & ConvertToSharedReport)
  | ({ outcome: 'rolled-back-paused'; message: string } & ConvertToSharedReport)
  | ({ outcome: 'rollback-failed'; message: string } & ConvertToSharedReport);

const CONVERT_TO_SHARED_OUTCOMES: readonly ConvertToSharedResponse['outcome'][] = [
  'converted',
  'converted-handoff-pending',
  'rolled-back',
  'rolled-back-paused',
  'rollback-failed',
];

function isConvertToSharedResponse(body: unknown): body is ConvertToSharedResponse {
  if (typeof body !== 'object' || body === null) return false;
  const { outcome, cancelledWakeups } = body as { outcome?: unknown; cancelledWakeups?: unknown };
  return (
    typeof outcome === 'string' &&
    (CONVERT_TO_SHARED_OUTCOMES as readonly string[]).includes(outcome) &&
    Array.isArray(cancelledWakeups)
  );
}

/**
 * Thrown by `convertSessionToShared` when the server may have committed the
 * conversion but the response cannot say so: a 2xx whose body is unreadable or
 * unrecognised, or a 5xx that carries no outcome body (a proxy's 502/504). It is
 * deliberately not an `ApiError`, which callers read as an explicit rejection.
 */
export class ConvertOutcomeUnknownError extends Error {
  public readonly status: number;

  constructor(status: number) {
    super(`The server's response (HTTP ${status}) does not say whether the session was converted`);
    this.name = 'ConvertOutcomeUnknownError';
    this.status = status;
  }
}

/**
 * Convert a personal worktree session into a shared-account session.
 * Resolves with the outcome for HTTP 200 and for the 500 outcomes that describe
 * what state the session was left in. A 2xx or 5xx without a recognised outcome
 * body throws `ConvertOutcomeUnknownError`. Any other failure (409
 * `session_already_shared` / `session_conversion_conflict`, 403, 404, 400, ...)
 * throws an `ApiError` carrying the server's message and `code`.
 */
export async function convertSessionToShared(sessionId: string): Promise<ConvertToSharedResponse> {
  const res = await api.sessions[':id']['convert-to-shared'].$post({ param: { id: sessionId } });
  const body: unknown = await res.json().catch(() => null);
  if (isConvertToSharedResponse(body) && (res.ok || res.status === 500)) {
    return body;
  }
  if (res.ok || res.status >= 500) {
    throw new ConvertOutcomeUnknownError(res.status);
  }
  const error = body as { error?: string; message?: string; code?: string; runningAsPreviousOwner?: unknown } | null;
  const serverMessage = error?.error?.trim() || error?.message?.trim() || undefined;
  const message =
    serverMessage ?? (res.statusText ? `Failed to convert session: ${res.statusText}` : 'Failed to convert session');
  // Widened: the 409s are thrown by the route, so its inferred type does not list them.
  const status: number = res.status;
  if (
    status === 409 &&
    (error?.code === 'conversion_not_completed' || error?.code === 'session_conversion_conflict')
  ) {
    const running = error.runningAsPreviousOwner;
    throw new ConversionFailedError(message, res.status, error.code, typeof running === 'boolean' ? running : undefined);
  }
  throw new ApiError(message, res.status, error?.code);
}

/**
 * Ask the session's agent to prepare for a conversion to a shared session. The
 * prepare state reaches the client on the session (`prepareForConversion`); the
 * response is null when the session has no agent worker to ask.
 */
export async function prepareConversion(sessionId: string): Promise<PrepareForConversionResponse> {
  const res = await api.sessions[':id']['convert-to-shared'].prepare.$post({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to prepare the conversion');
  }
  return await res.json();
}

/** Ask the agent of a prepare in progress to reply again. */
export async function remindConversionPrepare(sessionId: string): Promise<void> {
  const res = await api.sessions[':id']['convert-to-shared'].prepare.remind.$post({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to ask the agent again');
  }
}

/** Cancel the prepare step of a conversion. */
export async function cancelConversionPrepare(sessionId: string): Promise<void> {
  const res = await api.sessions[':id']['convert-to-shared'].prepare.$delete({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to cancel the prepare');
  }
}

/**
 * Resume a paused session.
 * Loads session from database and restores workers with new PTY processes.
 */
export async function resumeSession(sessionId: string): Promise<SessionResponse> {
  const res = await api.sessions[':id'].resume.$post({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to resume session');
  }
  return v.parse(SessionResponseSchema, await res.json());
}


/**
 * Add this session to its repository's set of designated Orchestrator
 * sessions. Other sessions' designations (if any) are unaffected -- a
 * repository row can have several designated sessions at once.
 * Only valid for worktree sessions.
 */
export async function raiseOrchestratorDesignation(sessionId: string): Promise<OrchestratorDesignationResponse> {
  const res = await api.sessions[':id']['orchestrator-designation'].$post({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to set Orchestrator designation');
  }
  return v.parse(OrchestratorDesignationResponseSchema, await res.json());
}

/**
 * Remove this session from its repository's set of designated Orchestrator
 * sessions. Other sessions' designations (if any) are unaffected.
 */
export async function clearOrchestratorDesignation(sessionId: string): Promise<ClearOrchestratorDesignationResponse> {
  const res = await api.sessions[':id']['orchestrator-designation'].$delete({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to clear Orchestrator designation');
  }
  return v.parse(ClearOrchestratorDesignationResponseSchema, await res.json());
}

export async function updateSessionMetadata(
  sessionId: string,
  updates: UpdateSessionRequest
): Promise<UpdateSessionResponse> {
  const res = await api.sessions[':id'].$patch({
    param: { id: sessionId },
    json: updates,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update session');
  }
  return v.parse(UpdateSessionResponseSchema, await res.json());
}

export interface CreateRepositoryResponse {
  repository: Repository;
}

export async function fetchRepositories(): Promise<RepositoriesResponse> {
  const res = await api.repositories.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch repositories');
  }
  return v.parse(RepositoriesResponseSchema, await res.json());
}

export async function fetchRepository(repositoryId: string): Promise<RepositoryResponse> {
  const res = await api.repositories[':id'].$get({ param: { id: repositoryId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch repository');
  }
  return v.parse(RepositoryResponseSchema, await res.json());
}

export async function registerRepository(request: CreateRepositoryRequest): Promise<CreateRepositoryResponse> {
  const res = await api.repositories.$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Failed to register repository');
  }
  return v.parse(RepositoryResponseSchema, await res.json());
}

/**
 * Unregister a repository. When `opts.removeSourceRepo` is `true`, the server
 * also removes the app-cloned source repository on disk (only meaningful when
 * the repository was registered via "Clone from URL"; ignored otherwise).
 * Sending no `opts` omits the request body entirely, which the server treats
 * as the default `removeSourceRepo: false`.
 */
export async function unregisterRepository(
  repositoryId: string,
  opts?: { removeSourceRepo?: boolean },
): Promise<void> {
  const init: RequestInit = { method: 'DELETE' };
  if (opts !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify({ removeSourceRepo: opts.removeSourceRepo });
  }
  const res = await fetch(`${API_BASE}/repositories/${repositoryId}`, init);
  if (!res.ok) {
    await handleApiError(res, 'Failed to unregister repository');
  }
}

/**
 * Start a server-side clone of a git URL into the shared source-repos
 * directory. Returns the `jobId` of the enqueued Clone Job (HTTP 202
 * Accepted); the client polls `fetchCloneJobStatus(jobId)` until the
 * status reaches a terminal state (`succeeded` or `failed`).
 *
 * Uses raw `fetch` because the server endpoint is not in the Hono RPC
 * client types.
 */
export async function cloneRepository(
  request: CloneRepositoryRequest
): Promise<CloneRepositoryResponse> {
  const res = await fetch(`${API_BASE}/repositories/clone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to start clone');
  }
  return v.parse(CloneRepositoryResponseSchema, await res.json());
}

/**
 * Poll the status of a Clone Job. Returns `{ status, error?, repositoryId? }`.
 * Callers should stop polling when `status === 'succeeded'` or
 * `status === 'failed'`.
 *
 * Uses raw `fetch` because the server endpoint is not in the Hono RPC
 * client types.
 */
export async function fetchCloneJobStatus(jobId: string): Promise<CloneJobStatusResponse> {
  const res = await fetch(`${API_BASE}/repositories/clone/${encodeURIComponent(jobId)}`);
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch clone job status');
  }
  return v.parse(CloneJobStatusResponseSchema, await res.json());
}

export interface UpdateRepositoryResponse {
  repository: Repository;
}

export async function updateRepository(
  repositoryId: string,
  request: UpdateRepositoryRequest
): Promise<UpdateRepositoryResponse> {
  const res = await api.repositories[':id'].$patch({
    param: { id: repositoryId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update repository');
  }
  return v.parse(RepositoryResponseSchema, await res.json());
}

export async function fetchWorktrees(repositoryId: string): Promise<WorktreesResponse> {
  const res = await api.repositories[':id'].worktrees.$get({ param: { id: repositoryId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch worktrees');
  }
  return v.parse(WorktreesResponseSchema, await res.json());
}

export async function fetchBranches(repositoryId: string): Promise<BranchesResponse> {
  const res = await api.repositories[':id'].branches.$get({ param: { id: repositoryId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch branches');
  }
  return v.parse(BranchesResponseSchema, await res.json());
}

export async function fetchSessionBranches(sessionId: string): Promise<BranchesResponse> {
  const res = await api.sessions[':sessionId'].branches.$get({ param: { sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch session branches');
  }
  return v.parse(BranchesResponseSchema, await res.json());
}

export async function fetchBranchCommits(sessionId: string, baseRef: string): Promise<BranchCommitsResponse> {
  const res = await api.sessions[':sessionId'].commits.$get({
    param: { sessionId },
    query: { base: baseRef },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch branch commits');
  }
  return v.parse(BranchCommitsResponseSchema, await res.json());
}

/**
 * Create a worktree synchronously (without taskId).
 * @deprecated Use createWorktreeAsync instead for non-blocking UI
 */
export async function createWorktree(
  repositoryId: string,
  request: CreateWorktreeRequest
): Promise<WorktreeAcceptedResponse> {
  const res = await api.repositories[':id'].worktrees.$post({
    param: { id: repositoryId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create worktree');
  }
  return v.parse(WorktreeAcceptedResponseSchema, await res.json());
}

/**
 * Create a worktree asynchronously.
 * The request must include a client-generated taskId for correlation.
 * Returns immediately with `{ accepted: true }`.
 * Listen to WebSocket for `worktree-creation-completed` or `worktree-creation-failed` events.
 */
export async function createWorktreeAsync(
  repositoryId: string,
  request: CreateWorktreeRequest
): Promise<WorktreeAcceptedResponse> {
  const res = await api.repositories[':id'].worktrees.$post({
    param: { id: repositoryId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create worktree');
  }
  return v.parse(WorktreeAcceptedResponseSchema, await res.json());
}

export async function fetchGitHubIssue(
  repositoryId: string,
  reference: string
): Promise<GitHubIssueResponse> {
  const res = await api.repositories[':id']['github-issue'].$post({
    param: { id: repositoryId },
    json: { reference },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch GitHub issue');
  }
  return v.parse(GitHubIssueResponseSchema, await res.json());
}

/**
 * Delete a worktree synchronously.
 * NOTE: This endpoint uses manual fetch because the server route uses a wildcard pattern
 * (`DELETE /:id/worktrees/*`) which Hono RPC client doesn't handle well.
 */
export async function deleteWorktree(
  repositoryId: string,
  worktreePath: string,
  force: boolean = false
): Promise<void> {
  const url = `${API_BASE}/repositories/${repositoryId}/worktrees/${encodeURIComponent(worktreePath)}${force ? '?force=true' : ''}`;
  const res = await fetch(url, {
    method: 'DELETE',
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete worktree');
  }
}

/**
 * Delete a worktree asynchronously.
 * The server enqueues a durable `worktree:delete` job and returns its
 * server-generated `jobId` immediately with `{ accepted: true, jobId }`.
 * Listen to WebSocket for `worktree-deletion-completed` or
 * `worktree-deletion-failed` events (the `taskId` field on those payloads
 * carries this same job id), or use `fetchJob(jobId)` as a recovery path.
 *
 * NOTE: This endpoint uses manual fetch because the server route uses a wildcard pattern
 * (`DELETE /:id/worktrees/*`) which Hono RPC client doesn't handle well.
 */
export async function deleteWorktreeAsync(
  repositoryId: string,
  worktreePath: string,
  force: boolean = false
): Promise<WorktreeDeletionAcceptedResponse> {
  const params = new URLSearchParams();
  if (force) params.set('force', 'true');
  params.set('async', 'true');
  const url = `${API_BASE}/repositories/${repositoryId}/worktrees/${encodeURIComponent(worktreePath)}?${params.toString()}`;
  const res = await fetch(url, {
    method: 'DELETE',
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete worktree');
  }
  // The server's sync 200 branch ({ success, cleanupCommandResult? }) is unreachable
  // from here: this function always sends async=true, so only the 202 body arrives.
  return v.parse(WorktreeDeletionAcceptedResponseSchema, await res.json());
}

export async function fetchAgents(): Promise<AgentsResponse> {
  const res = await api.agents.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch agents');
  }
  return v.parse(AgentsResponseSchema, await res.json());
}

export async function fetchAgent(agentId: string): Promise<AgentResponse> {
  const res = await api.agents[':id'].$get({ param: { id: agentId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch agent');
  }
  return v.parse(AgentResponseSchema, await res.json());
}

export async function registerAgent(request: CreateAgentRequest): Promise<AgentResponse> {
  const res = await api.agents.$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Failed to register agent');
  }
  return v.parse(AgentResponseSchema, await res.json());
}

export async function updateAgent(
  agentId: string,
  request: UpdateAgentRequest
): Promise<AgentResponse> {
  const res = await api.agents[':id'].$patch({
    param: { id: agentId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update agent');
  }
  return v.parse(AgentResponseSchema, await res.json());
}

export async function unregisterAgent(agentId: string): Promise<void> {
  const res = await api.agents[':id'].$delete({ param: { id: agentId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to unregister agent');
  }
}

// ===========================================================================
// Embedded Agents API
// ===========================================================================

export async function fetchEmbeddedAgents(): Promise<EmbeddedAgentsListResponse> {
  const res = await api['embedded-agents'].$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch embedded agents');
  }
  return v.parse(EmbeddedAgentsListResponseSchema, await res.json());
}

export async function createEmbeddedAgent(
  request: CreateEmbeddedAgentRequest
): Promise<EmbeddedAgentResponse> {
  const res = await api['embedded-agents'].$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create embedded agent');
  }
  return v.parse(EmbeddedAgentResponseSchema, await res.json());
}

export async function updateEmbeddedAgent(
  embeddedAgentId: string,
  request: UpdateEmbeddedAgentRequest
): Promise<EmbeddedAgentResponse> {
  const res = await api['embedded-agents'][':id'].$patch({
    param: { id: embeddedAgentId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update embedded agent');
  }
  return v.parse(EmbeddedAgentResponseSchema, await res.json());
}

export async function deleteEmbeddedAgent(embeddedAgentId: string): Promise<void> {
  const res = await api['embedded-agents'][':id'].$delete({ param: { id: embeddedAgentId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete embedded agent');
  }
}

// ===========================================================================
// Skills API
// ===========================================================================

/**
 * Fetch available slash command skills.
 * Uses raw fetch because the server route may not be in the Hono RPC client types yet.
 */
export async function fetchSkills(): Promise<SkillsResponse> {
  const res = await fetch(`${API_BASE}/skills`);
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch skills');
  }
  return v.parse(SkillsResponseSchema, await res.json());
}

export async function openPath(path: string): Promise<void> {
  const res = await api.system.open.$post({ json: { path } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to open path');
  }
}

export async function openInVSCode(path: string): Promise<void> {
  if (getVSCodeOpenMode() === 'remote-url-scheme') {
    const host = getVSCodeRemoteHost() ?? getUserAccessibleHost();
    const url = buildVSCodeRemoteUrl(path, host);
    window.open(url, '_self');
    return;
  }
  const res = await api.system['open-in-vscode'].$post({ json: { path } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to open in VS Code');
  }
}

// Session validation
export async function validateSessions(): Promise<SessionsValidationResponse> {
  const res = await api.sessions.validate.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to validate sessions');
  }
  return v.parse(SessionsValidationResponseSchema, await res.json());
}

export async function deleteInvalidSession(sessionId: string): Promise<void> {
  const res = await api.sessions[':id'].invalid.$delete({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete invalid session');
  }
}

// ===========================================================================
// Jobs API
// ===========================================================================

// Re-export job types from shared package
// These are the WIRE types (the job payload is `unknown`); the server-side `Job` lives in shared `types/job.ts`.
// The two are deliberately distinct, so do not merge them.
export type { JobWire as Job, JobsResponseWire as JobsResponse, JobStatsWire as JobStats, JobStatus, JobType };

/**
 * Parameters for fetching jobs.
 */
export interface FetchJobsParams {
  status?: JobStatus;
  type?: JobType;
  limit?: number;
  offset?: number;
}

export async function fetchJobs(params?: FetchJobsParams): Promise<JobsResponseWire> {
  // Build query object - only include defined values
  const query: Record<string, string> = {};
  if (params?.status) {
    query.status = params.status;
  }
  if (params?.type) {
    query.type = params.type;
  }
  if (params?.limit !== undefined) {
    query.limit = String(params.limit);
  }
  if (params?.offset !== undefined) {
    query.offset = String(params.offset);
  }

  const res = await api.jobs.$get({ query });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch jobs');
  }
  return v.parse(JobsResponseSchema, await res.json());
}

export async function fetchJobStats(): Promise<JobStatsWire> {
  const res = await api.jobs.stats.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch job stats');
  }
  return v.parse(JobStatsSchema, await res.json());
}

export async function fetchJob(jobId: string): Promise<JobWire> {
  const res = await api.jobs[':id'].$get({ param: { id: jobId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch job');
  }
  return v.parse(JobSchema, await res.json());
}

export async function retryJob(jobId: string): Promise<void> {
  const res = await api.jobs[':id'].retry.$post({ param: { id: jobId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to retry job');
  }
}

export async function cancelJob(jobId: string): Promise<void> {
  const res = await api.jobs[':id'].$delete({ param: { id: jobId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to cancel job');
  }
}

// ===========================================================================
// Worktree Pull
// ===========================================================================

/**
 * Pull a worktree asynchronously (git pull --ff-only).
 * Returns immediately with `{ accepted: true }`.
 * Listen to WebSocket for `worktree-pull-completed` or `worktree-pull-failed` events.
 */
export async function pullWorktreeAsync(
  repositoryId: string,
  worktreePath: string,
  taskId: string
): Promise<WorktreeAcceptedResponse> {
  const res = await api.repositories[':id'].worktrees.pull.$post({
    param: { id: repositoryId },
    json: { worktreePath, taskId },
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
    throw new Error(error.error || 'Failed to pull worktree');
  }
  return v.parse(WorktreeAcceptedResponseSchema, await res.json());
}

// ===========================================================================
// Repository Default Branch
// ===========================================================================

export async function refreshDefaultBranch(repositoryId: string): Promise<RefreshDefaultBranchResponse> {
  const res = await api.repositories[':id']['refresh-default-branch'].$post({
    param: { id: repositoryId },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to refresh default branch');
  }
  // Parsed through the (strict) wire schema rather than cast: a server body
  // that gains a field, or drops/empties `defaultBranch`, fails here loudly.
  return v.parse(RefreshDefaultBranchResponseSchema, await res.json());
}

// ===========================================================================
// Repository Description Generation
// ===========================================================================

/**
 * Generate a description for a repository based on its README.
 * Uses raw fetch because the server endpoint may not be in the Hono RPC client types yet.
 */
export async function generateRepositoryDescription(
  repositoryId: string
): Promise<GenerateRepositoryDescriptionResponse> {
  const res = await fetch(`${API_BASE}/repositories/${repositoryId}/generate-description`, {
    method: 'POST',
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to generate description');
  }
  return v.parse(GenerateRepositoryDescriptionResponseSchema, await res.json());
}

// ===========================================================================
// Session Memo
// ===========================================================================

export async function fetchSessionMemo(sessionId: string): Promise<string | null> {
  const res = await api.sessions[':id'].memo.$get({ param: { id: sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch session memo');
  }
  return v.parse(SessionMemoResponseSchema, await res.json()).content;
}

/**
 * Write (or, on empty content, delete) a session's memo. The server is the
 * source of truth: its response `content` (never the locally-typed `content`
 * argument) is what callers must write into the query cache -- see R4/R6 in
 * docs/design/session-worker-design.md#session-memo.
 */
export async function updateSessionMemo(sessionId: string, content: string): Promise<SessionMemoResponse> {
  const res = await api.sessions[':id'].memo.$put({ param: { id: sessionId }, json: { content } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update session memo');
  }
  return v.parse(SessionMemoResponseSchema, await res.json());
}

// ===========================================================================
// Session PR Link
// ===========================================================================

export async function fetchSessionPrLink(sessionId: string): Promise<SessionPrLinkResponse> {
  const res = await api.sessions[':sessionId']['pr-link'].$get({ param: { sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch session PR link');
  }
  return v.parse(SessionPrLinkResponseSchema, await res.json());
}

// ===========================================================================
// Remote Branch Status
// ===========================================================================

export async function getRemoteBranchStatus(
  repositoryId: string,
  branch: string
): Promise<RemoteBranchStatus> {
  const res = await api.repositories[':id'].branches[':branch']['remote-status'].$get({
    param: { id: repositoryId, branch },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to get remote branch status');
  }
  return v.parse(RemoteBranchStatusSchema, await res.json());
}

// ===========================================================================
// Repository Slack Integration
// ===========================================================================

/**
 * Fetch Slack integration settings for a repository.
 * Returns null if no integration exists (404 response).
 */
export async function fetchRepositorySlackIntegration(
  repositoryId: string
): Promise<RepositorySlackIntegration | null> {
  const res = await api.repositories[':id'].integrations.slack.$get({
    param: { id: repositoryId },
  });
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch Slack integration');
  }
  return v.parse(RepositorySlackIntegrationSchema, await res.json());
}

export interface UpdateRepositorySlackIntegrationRequest {
  webhookUrl: string;
  enabled: boolean;
}

/**
 * Update or create Slack integration settings for a repository.
 */
export async function updateRepositorySlackIntegration(
  repositoryId: string,
  data: UpdateRepositorySlackIntegrationRequest
): Promise<RepositorySlackIntegration> {
  const res = await api.repositories[':id'].integrations.slack.$put({
    param: { id: repositoryId },
    json: data,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update Slack integration');
  }
  return v.parse(RepositorySlackIntegrationSchema, await res.json());
}

/**
 * Send a test notification to the repository's Slack webhook.
 */
export async function testRepositorySlackIntegration(repositoryId: string): Promise<void> {
  const res = await api.repositories[':id'].integrations.slack.test.$post({
    param: { id: repositoryId },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to send test notification');
  }
}

// ===========================================================================
// Notification Settings
// ===========================================================================

export async function fetchNotificationStatus(): Promise<NotificationStatus> {
  const res = await api.settings.notifications.status.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch notification status');
  }
  return v.parse(NotificationStatusResponseSchema, await res.json());
}

// ===========================================================================
// System Health
// ===========================================================================

export async function fetchSystemHealth(): Promise<SystemHealthResponse> {
  const res = await fetch(`${API_BASE}/system/health`);
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch system health');
  }
  return v.parse(SystemHealthResponseSchema, await res.json());
}

// ===========================================================================
// Worker Messages
// ===========================================================================

export async function sendWorkerMessage(
  sessionId: string,
  toWorkerId: string,
  content: string,
  files?: File[],
): Promise<SendWorkerMessageResponse> {
  const formData = new FormData();
  formData.append('toWorkerId', toWorkerId);
  formData.append('content', content);
  for (const file of files ?? []) {
    formData.append('files', file);
  }
  const res = await fetch(`${API_BASE}/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to send worker message');
  }
  return v.parse(SendWorkerMessageResponseSchema, await res.json());
}

// ===========================================================================
// Authentication
// ===========================================================================

export async function login(request: LoginRequest): Promise<LoginResponse> {
  const res = await api.auth.login.$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Login failed');
  }
  return v.parse(LoginResponseSchema, await res.json());
}

export async function logout(): Promise<void> {
  const res = await api.auth.logout.$post();
  if (!res.ok) {
    await handleApiError(res, 'Logout failed');
  }
}

export async function fetchCurrentUser(): Promise<CurrentUserResponse> {
  const res = await api.auth.me.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch current user');
  }
  return v.parse(CurrentUserResponseSchema, await res.json());
}

export async function updateAuthPreferences(
  preferences: UserPreferences
): Promise<UpdateUserPreferencesResponse> {
  const res = await api.auth.me.preferences.$patch({ json: preferences });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update preferences');
  }
  return v.parse(UpdateUserPreferencesResponseSchema, await res.json());
}

// ===========================================================================
// Review Queue
// ===========================================================================

export async function fetchReviewQueue(): Promise<ReviewQueueGroup[]> {
  const res = await api['review-queue'].$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch review queue');
  }
  return v.parse(ReviewQueueResponseSchema, await res.json());
}

export async function addReviewComment(
  workerId: string,
  comment: { file: string; line: number; body: string }
): Promise<v.InferOutput<typeof ReviewCommentSchema>> {
  const res = await api['review-queue'][':workerId'].comments.$post({
    param: { workerId },
    json: comment,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to add review comment');
  }
  return v.parse(ReviewCommentSchema, await res.json());
}

export async function updateReviewStatus(
  workerId: string,
  status: 'completed'
): Promise<ReviewStatusResponse> {
  const res = await api['review-queue'][':workerId'].status.$patch({
    param: { workerId },
    json: { status },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update review status');
  }
  return v.parse(ReviewStatusResponseSchema, await res.json());
}

// ===========================================================================
// Message Templates
// ===========================================================================

export async function fetchMessageTemplates(): Promise<MessageTemplatesResponse> {
  const res = await fetch(`${API_BASE}/message-templates`);
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch message templates');
  }
  return v.parse(MessageTemplatesResponseSchema, await res.json());
}

export async function createMessageTemplate(title: string, content: string): Promise<MessageTemplateResponse> {
  const res = await fetch(`${API_BASE}/message-templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, content }),
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create message template');
  }
  return v.parse(MessageTemplateResponseSchema, await res.json());
}

export async function updateMessageTemplate(
  id: string,
  updates: { title?: string; content?: string }
): Promise<MessageTemplateResponse> {
  const res = await fetch(`${API_BASE}/message-templates/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update message template');
  }
  return v.parse(MessageTemplateResponseSchema, await res.json());
}

export async function deleteMessageTemplate(id: string): Promise<SuccessResponse> {
  const res = await fetch(`${API_BASE}/message-templates/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete message template');
  }
  return v.parse(SuccessResponseSchema, await res.json());
}

export async function reorderMessageTemplates(orderedIds: string[]): Promise<SuccessResponse> {
  const res = await fetch(`${API_BASE}/message-templates/reorder`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderedIds }),
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to reorder message templates');
  }
  return v.parse(SuccessResponseSchema, await res.json());
}

// ===========================================================================
// HTML Artifacts (history page, phase 2)
// ===========================================================================

/**
 * Fetch the HTML artifacts visible to the caller (their own plus those owned
 * by a registered shared account), newest first (server contract --
 * do not client-side re-sort). Parsed through `ArtifactsListResponseSchema`
 * at the wire boundary rather than blindly cast, so a server/client field
 * drift fails loudly instead of silently dropping data (see
 * `.claude/rules/pre-pr-completeness.md` Q10).
 *
 * `sessionId` is an optional secondary filter that narrows the
 * list to artifacts created in that session. Omitting it is byte-identical
 * to the original no-arg call -- the Hono RPC client appends a (harmless but
 * test-visible) trailing `?` once a `query` object is passed at all, so the
 * no-sessionId branch intentionally calls `$get()` with no args rather than
 * `$get({ query: {} })`.
 */
export async function fetchArtifacts(sessionId?: string): Promise<Artifact[]> {
  const res = sessionId
    ? await api.artifacts.$get({ query: { sessionId } })
    : await api.artifacts.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch artifacts');
  }
  const parsed = v.parse(ArtifactsListResponseSchema, await res.json());
  return parsed.artifacts;
}

export async function deleteArtifact(id: string): Promise<void> {
  const res = await api.artifacts[':id'].$delete({ param: { id } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete artifact');
  }
}

// ===========================================================================
// Session Bookmarks (#1379)
// ===========================================================================

/**
 * Fetch the bookmarks visible to the caller (their own plus those owned by a
 * registered shared account), newest first (server contract -- do not
 * client-side re-sort). Parsed through `BookmarksListResponseSchema` at the
 * wire boundary rather than blindly cast, so a server/client field drift
 * fails loudly instead of silently dropping data (see
 * `.claude/rules/pre-pr-completeness.md` Q10).
 *
 * `sessionId` is an optional secondary filter that narrows the list to
 * bookmarks registered from that session. Omitting it is byte-identical to
 * the original no-arg call -- the Hono RPC client appends a (harmless but
 * test-visible) trailing `?` once a `query` object is passed at all, so the
 * no-sessionId branch intentionally calls `$get()` with no args rather than
 * `$get({ query: {} })` (same quirk as `fetchArtifacts`).
 */
export async function fetchBookmarks(sessionId?: string): Promise<Bookmark[]> {
  const res = sessionId
    ? await api.bookmarks.$get({ query: { sessionId } })
    : await api.bookmarks.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch bookmarks');
  }
  const parsed = v.parse(BookmarksListResponseSchema, await res.json());
  return parsed.bookmarks;
}

/**
 * Register a new bookmark. `title` is passed through as-is (undefined stays
 * undefined -- the server treats an absent/empty title as `null` and the
 * client displays the URL in that case). The server is the trust boundary
 * for the URL scheme allowlist (`http:`/`https:` only, S4); a rejected
 * scheme surfaces as a 400 via `handleApiError`.
 */
export async function createBookmark(
  url: string,
  title: string | undefined,
  sessionId: string
): Promise<Bookmark> {
  const res = await api.bookmarks.$post({ json: { url, title, sessionId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create bookmark');
  }
  const json = await res.json();
  return v.parse(BookmarkSchema, json.bookmark);
}

export async function deleteBookmark(id: string): Promise<void> {
  const res = await api.bookmarks[':id'].$delete({ param: { id } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete bookmark');
  }
}

// ===========================================================================
// Notification Center (client phase, #1354)
// ===========================================================================

/**
 * Fetch the caller's composed notification feed (newest first -- server
 * contract, do not client-side re-sort). Parsed through
 * `NotificationsResponseSchema` at the wire boundary rather than blindly
 * cast, so a server/client field drift fails loudly instead of silently
 * dropping data (see `.claude/rules/pre-pr-completeness.md` Q10).
 */
export async function fetchNotifications(): Promise<NotificationsResponse> {
  const res = await api.notifications.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch notifications');
  }
  return v.parse(NotificationsResponseSchema, await res.json());
}

/**
 * Advance the caller's notification-seen cursor. `lastSeenAt` must be the
 * newest fetched item's `occurredAt` (never `Date.now()` -- see
 * docs/design/notification-center.md R4.1/R2 and the server's future-
 * timestamp rejection).
 */
export async function markNotificationsSeen(lastSeenAt: string): Promise<NotificationsSeenResponse> {
  const res = await api.notifications.seen.$put({ json: { lastSeenAt } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update notification cursor');
  }
  return v.parse(NotificationsSeenResponseSchema, await res.json());
}

// ===========================================================================
// Shared Accounts API (epic #1841; Release 2 retires the env-var import
// bridge -- see docs/design/shared-orchestrator-session.md's rollout table)
// ===========================================================================

/**
 * Fetch every registered shared account, with per-account bound-repository
 * and session counts. Parsed through `ListSharedAccountsResponseSchema` at
 * the wire boundary rather than blindly cast, so a server/client field drift
 * fails loudly instead of silently dropping data (see
 * `.claude/rules/pre-pr-completeness.md` Q10).
 */
export async function fetchSharedAccounts(): Promise<SharedAccountsResponse> {
  const res = await api['shared-accounts'].$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch shared accounts');
  }
  return v.parse(ListSharedAccountsResponseSchema, await res.json());
}

export async function registerSharedAccount(username: string): Promise<RegisterSharedAccountResponse> {
  const res = await api['shared-accounts'].$post({ json: { username } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to register shared account');
  }
  return v.parse(RegisterSharedAccountResponseSchema, await res.json());
}

export async function unregisterSharedAccount(username: string): Promise<void> {
  const res = await api['shared-accounts'][':username'].$delete({ param: { username } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to unregister shared account');
  }
}

// ===========================================================================
// Inbound webhook endpoints (nested under their repository)
// ===========================================================================

export async function fetchInboundWebhookEndpoints(
  repositoryId: string,
): Promise<InboundWebhookEndpointsListResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'].$get({ param: { repositoryId } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch inbound webhook endpoints');
  }
  return v.parse(InboundWebhookEndpointsListResponseSchema, await res.json());
}

export async function fetchInboundWebhookEndpoint(
  repositoryId: string,
  id: string,
): Promise<InboundWebhookEndpointResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'][':id'].$get({
    param: { repositoryId, id },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch inbound webhook endpoint');
  }
  return v.parse(InboundWebhookEndpointResponseSchema, await res.json());
}

/**
 * Narrow the result on `secretSource`: only `'generated'` carries a `secret`
 * (readable once); an entered secret is never echoed back.
 */
export async function createInboundWebhookEndpoint(
  repositoryId: string,
  request: CreateInboundWebhookEndpointRequest,
): Promise<InboundWebhookEndpointWithSecretResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'].$post({
    param: { repositoryId },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create inbound webhook endpoint');
  }
  return v.parse(InboundWebhookEndpointWithSecretResponseSchema, await res.json());
}

export async function updateInboundWebhookEndpoint(
  repositoryId: string,
  id: string,
  request: UpdateInboundWebhookEndpointRequest,
): Promise<InboundWebhookEndpointResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'][':id'].$patch({
    param: { repositoryId, id },
    json: request,
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update inbound webhook endpoint');
  }
  return v.parse(InboundWebhookEndpointResponseSchema, await res.json());
}

export async function deleteInboundWebhookEndpoint(repositoryId: string, id: string): Promise<void> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'][':id'].$delete({
    param: { repositoryId, id },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete inbound webhook endpoint');
  }
}

/** With no `secret` the server generates one; the result narrows on `secretSource` like create. */
export async function rotateInboundWebhookEndpointSecret(
  repositoryId: string,
  id: string,
  secret?: string,
): Promise<InboundWebhookEndpointWithSecretResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'][':id']['rotate-secret'].$post({
    param: { repositoryId, id },
    json: secret === undefined ? {} : { secret },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to rotate secret');
  }
  return v.parse(InboundWebhookEndpointWithSecretResponseSchema, await res.json());
}

export async function clearInboundWebhookEndpointPreviousSecret(
  repositoryId: string,
  id: string,
): Promise<InboundWebhookEndpointResponse> {
  const res = await api.repositories[':repositoryId']['inbound-webhook-endpoints'][':id']['clear-previous-secret'].$post({
    param: { repositoryId, id },
  });
  if (!res.ok) {
    await handleApiError(res, 'Failed to end previous secret');
  }
  return v.parse(InboundWebhookEndpointResponseSchema, await res.json());
}

// ===========================================================================
// Human TODO list
// ===========================================================================

export interface FetchTodosFilter {
  status?: TodoStatus;
  scope?: TodoScope;
  assignee?: string;
  sessionId?: string;
  /** Multi-user only: list just the items assigned to me, created by me, or in a session I own or that is shared. */
  view?: 'mine-and-shared';
}

/**
 * Fetch TODO items, optionally filtered. Parsed through
 * `TodosListResponseSchema` at the wire boundary so a server/client field
 * drift fails loudly. Undefined filters are omitted from the query string.
 */
export async function fetchTodos(filter: FetchTodosFilter = {}): Promise<Todo[]> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined) query[key] = value;
  }
  const res = await api.todos.$get({ query });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch Todo items');
  }
  const parsed = v.parse(TodosListResponseSchema, await res.json());
  return parsed.todos;
}

/**
 * The write calls below return the server-composed item, parsed strictly. A
 * caller refetches the lists afterwards instead of patching a cache from this
 * return value (N1).
 */
export async function createTodo(request: CreateTodoRequest): Promise<Todo> {
  const res = await api.todos.$post({ json: request });
  if (!res.ok) {
    await handleApiError(res, 'Failed to create Todo item');
  }
  return v.parse(TodoResponseSchema, await res.json()).todo;
}

export async function updateTodo(id: string, patch: UpdateTodoRequest): Promise<Todo> {
  const res = await api.todos[':id'].$patch({ param: { id }, json: patch });
  if (!res.ok) {
    await handleApiError(res, 'Failed to update Todo item');
  }
  return v.parse(TodoResponseSchema, await res.json()).todo;
}

/** `text` is required by the server when the item is a question. */
export async function resolveTodo(id: string, text?: string): Promise<Todo> {
  const res = await api.todos[':id'].resolve.$post({ param: { id }, json: { text } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to resolve Todo item');
  }
  return v.parse(TodoResponseSchema, await res.json()).todo;
}

export async function dismissTodo(id: string): Promise<Todo> {
  const res = await api.todos[':id'].dismiss.$post({ param: { id } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to dismiss Todo item');
  }
  return v.parse(TodoResponseSchema, await res.json()).todo;
}

export async function deleteTodo(id: string): Promise<void> {
  const res = await api.todos[':id'].$delete({ param: { id } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to delete Todo item');
  }
}

/** One item and its timeline, in the order the server returns it (the client does not sort). */
export async function fetchTodoDetail(id: string): Promise<TodoDetailResponse> {
  const res = await api.todos[':id'].$get({ param: { id } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch Todo item');
  }
  return v.parse(TodoDetailResponseSchema, await res.json());
}

/** Leaves a reply on an open or done item; the status is unchanged. Returns the refreshed item and timeline. */
export async function commentTodo(id: string, text: string): Promise<TodoDetailResponse> {
  const res = await api.todos[':id'].comments.$post({ param: { id }, json: { text } });
  if (!res.ok) {
    await handleApiError(res, 'Failed to comment on Todo item');
  }
  return v.parse(TodoDetailResponseSchema, await res.json());
}

/**
 * Moves an open item to another live session. The server picks the delivery worker for an
 * agent-created item; `workerId` pins one. Returns the moved item.
 */
export async function moveTodo(id: string, body: { sessionId: string; workerId?: string }): Promise<Todo> {
  const res = await api.todos[':id'].move.$post({ param: { id }, json: body });
  if (!res.ok) {
    await handleApiError(res, 'Failed to move Todo item');
  }
  return v.parse(TodoResponseSchema, await res.json()).todo;
}

/** The member directory (id and username only) that backs the assignee pickers. */
export async function fetchUsers(): Promise<UsersListResponse['users']> {
  const res = await api.users.$get();
  if (!res.ok) {
    await handleApiError(res, 'Failed to fetch users');
  }
  return v.parse(UsersListResponseSchema, await res.json()).users;
}
