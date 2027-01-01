/**
 * Base class for API errors
 */
export class ApiError extends Error {
  public readonly statusCode: number;
  /** Optional machine-readable error code surfaced in the HTTP response body. */
  public readonly code?: string;

  constructor(message: string, statusCode: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * 400 Bad Request - Validation or input errors
 */
export class ValidationError extends ApiError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'ValidationError';
  }
}

/**
 * 403 Forbidden - Authenticated but not permitted to perform this action
 */
export class ForbiddenError extends ApiError {
  constructor(message: string) {
    super(message, 403);
    this.name = 'ForbiddenError';
  }
}

/**
 * 404 Not Found - Resource not found
 */
export class NotFoundError extends ApiError {
  constructor(resource: string) {
    super(`${resource} not found`, 404);
    this.name = 'NotFoundError';
  }
}

/**
 * 409 Conflict - Resource conflict
 */
export class ConflictError extends ApiError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'ConflictError';
  }
}

/**
 * 500 Internal Server Error
 */
export class InternalError extends ApiError {
  constructor(message: string = 'Internal server error') {
    super(message, 500);
    this.name = 'InternalError';
  }
}

/**
 * 404 Not Found - Repository not resolvable by id.
 * Used by session creation flows that require a valid repository.
 */
export class RepositoryNotFoundError extends ApiError {
  constructor(repositoryId: string) {
    super(`Repository not found: ${repositoryId}`, 404, 'repository_not_found');
    this.name = 'RepositoryNotFoundError';
  }
}

/**
 * 409 Conflict - Session exists but is marked orphaned and cannot be resumed.
 * Distinct from `NotFoundError` so clients can offer a "delete orphan" flow
 * rather than treat the session as already-deleted.
 */
export class SessionOrphanedError extends ApiError {
  constructor(sessionId: string) {
    super(`Session ${sessionId} is orphaned and cannot be resumed`, 409, 'session_orphaned');
    this.name = 'SessionOrphanedError';
  }
}

/**
 * 409 Conflict - The session's folder is not there, or could not be read, so it
 * cannot be resumed. The session stays as it is.
 */
export class SessionFolderUnavailableError extends ApiError {
  constructor(
    public readonly outcome: 'missing' | 'unknown',
    /** The filesystem error code, when the check raised one. */
    public readonly fsCode?: string,
  ) {
    super(
      outcome === 'missing'
        ? "This session's folder was not found. Put it back, then resume again."
        : `This session's folder could not be read (${fsCode ?? 'unknown error'}). Fix the access, then resume again.`,
      409,
      outcome === 'missing' ? 'session_folder_missing' : 'session_folder_unreadable',
    );
    this.name = 'SessionFolderUnavailableError';
  }
}

/**
 * 500 - The session exists but could not be started again. The message is fixed:
 * the cause goes to the server log only.
 */
export class SessionStartFailedError extends ApiError {
  constructor() {
    super('The session could not be started. See the server log.', 500, 'session_start_failed');
    this.name = 'SessionStartFailedError';
  }
}

/**
 * 409 Conflict - Another operation holds the session, so it was not resumed.
 */
export class SessionBusyError extends ApiError {
  constructor() {
    super('Another operation on this session is in progress. Try again shortly.', 409, 'session_busy');
    this.name = 'SessionBusyError';
  }
}

/**
 * 409 Conflict - The session's owner is already a registered shared account,
 * so there is nothing to convert. Distinct code so a client can tell it from a
 * lost conversion race.
 */
export class SessionAlreadySharedError extends ApiError {
  constructor(sessionId: string) {
    super(`Session ${sessionId} is already a shared session`, 409, 'session_already_shared');
    this.name = 'SessionAlreadySharedError';
  }
}

/** The one wording of the "another request holds this session" conflicts. */
function sessionBusyMessage(sessionId: string, detail?: string): string {
  return `Session ${sessionId} is busy with another request${detail ? `: ${detail}` : ''}`;
}

/**
 * 409 Conflict - Another conversion of the same session is in flight or won
 * the compare-and-set on `sessions.created_by`; this request changed nothing.
 */
export class SessionConversionConflictError extends ApiError {
  /**
   * As on `ConversionNotCompletedError`. Left undefined, and so out of the
   * response, when the conflict was met before the pause or the previous owner
   * no longer owns the session.
   */
  runningAsPreviousOwner?: boolean;

  constructor(sessionId: string, detail?: string) {
    super(sessionBusyMessage(sessionId, detail), 409, 'session_conversion_conflict');
    this.name = 'SessionConversionConflictError';
  }
}

/**
 * 409 Conflict - The agent could not be asked to prepare for a conversion, so no
 * prepare was started; the message says why.
 */
export class ConversionPrepareFailedError extends ApiError {
  constructor(reason: string, options: { cause?: unknown } = {}) {
    super(reason, 409, 'conversion_prepare_failed');
    this.name = 'ConversionPrepareFailedError';
    this.cause = options.cause;
  }
}

/**
 * 409 Conflict - A conversion failed and the server knows the ownership did not
 * change; the message says why. A 5xx is left for when it does not know.
 */
export class ConversionNotCompletedError extends ApiError {
  /**
   * Whether the session is running under the previous owner as the failure is
   * reported; `false` means it is paused. The conversion service sets it, and
   * leaves it undefined when it cannot tell that owner still has the session.
   */
  runningAsPreviousOwner?: boolean;

  constructor(reason: string, options: { cause?: unknown } = {}) {
    super(reason, 409, 'conversion_not_completed');
    this.name = 'ConversionNotCompletedError';
    this.cause = options.cause;
  }
}

/**
 * 409 Conflict - The session is being paused. Between killing its workers and
 * leaving memory the session still exists with every PTY cleared, so any path
 * that would re-activate a worker is refused until the pause finishes.
 */
export class SessionPausingError extends ApiError {
  constructor(sessionId: string) {
    super(`Session ${sessionId} is pausing`, 409, 'session_pausing');
    this.name = 'SessionPausingError';
  }
}

/**
 * 409 Conflict - The session is being deleted. Between the deletion's first
 * notification and the session leaving memory it still exists, so any path
 * that would activate or restore a worker is refused until the deletion ends.
 */
export class SessionDeletingError extends ApiError {
  constructor(sessionId: string) {
    super(`Session ${sessionId} is being deleted`, 409, 'session_deleting');
    this.name = 'SessionDeletingError';
  }
}

/**
 * 503 Service Unavailable - A terminal was about to start after server shutdown
 * had begun.
 */
export class ServerStoppingError extends ApiError {
  constructor() {
    super('The server is shutting down', 503, 'server_stopping');
    this.name = 'ServerStoppingError';
  }
}

/**
 * 409 Conflict - A deletion was requested while a resume or an ownership
 * conversion holds the session's lifecycle lock. Nothing was deleted; the
 * caller retries once that operation finishes.
 */
export class SessionLifecycleBusyError extends ApiError {
  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is being resumed or converted; retry the deletion once that finishes`,
      409,
      'session_lifecycle_busy',
    );
    this.name = 'SessionLifecycleBusyError';
  }
}

/**
 * 409 Conflict - An edit of a session that is not in memory was requested while
 * a resume holds its lifecycle lock. Nothing was written: the resume has its
 * own copy of the row and would save the old value back over the edit.
 */
export class SessionResumeInProgressError extends ApiError {
  constructor(sessionId: string) {
    super(
      sessionBusyMessage(sessionId, 'a resume is in progress. Try again once it finishes.'),
      409,
      'session_lifecycle_busy',
    );
    this.name = 'SessionResumeInProgressError';
  }
}

/**
 * 409 Conflict - A restart of this worker is already in progress; this request
 * changed nothing.
 */
export class WorkerRestartInProgressError extends ApiError {
  constructor() {
    super('This agent is already restarting. Try again in a moment.', 409, 'worker_restart_in_progress');
    this.name = 'WorkerRestartInProgressError';
  }
}
