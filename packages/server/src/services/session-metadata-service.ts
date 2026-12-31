/**
 * SessionMetadataService - Handles session metadata updates (title).
 *
 * Responsibilities:
 * - Update session title for active and inactive sessions
 * - Write a session's parent link
 * - Persist metadata changes to the repository
 * - Broadcast updates via session lifecycle callbacks
 *
 * Supports two code paths:
 * - Active sessions: modifies in-memory InternalSession and persists
 * - Inactive sessions: writes the one edited column to SessionRepository, then
 *   applies the edit as for an active session if it has entered memory meanwhile.
 *   Refused, with nothing written, while a resume of the session is in progress
 *
 * Also provides syncBranchFromGit, which updates worktreeId after an
 * external branch change detected by fs.watch. This does NOT call git
 * itself -- the branch has already changed in git by the time it runs.
 */

import type { Session } from '@agent-console/shared';
import type { InternalSession } from './internal-types.js';
import type { SessionRepository } from '../repositories/index.js';
import type { SessionLifecycleCallbacks } from './session-lifecycle-types.js';
import { createLogger } from '../lib/logger.js';
import { SessionDeletingError, SessionPausingError, SessionResumeInProgressError } from '../lib/errors.js';

const logger = createLogger('session-metadata');

export type SessionMetadataUpdateResult = {
  success: boolean;
  title?: string;
  branch?: string;
  error?: string;
};

/**
 * Dependencies injected by SessionManager.
 * Uses closures to capture late-bound state so values are always current at call time.
 */
export interface SessionMetadataDeps {
  getSession: (id: string) => InternalSession | undefined;
  /** Whether a resume holds the session's lifecycle lock right now. */
  isResumeInProgress: (id: string) => boolean;
  sessionRepository: SessionRepository;
  persistSession: (session: InternalSession) => Promise<void>;
  toPublicSession: (session: InternalSession) => Session;
  getSessionLifecycleCallbacks: () => SessionLifecycleCallbacks | undefined;
  updateGitDiffWorkersAfterBranchRename: (sessionId: string) => Promise<void>;
}

export class SessionMetadataService {
  constructor(private readonly deps: SessionMetadataDeps) {}

  /**
   * Update session metadata (title).
   *
   * For active sessions: modifies the in-memory session, persists, and broadcasts.
   * For inactive sessions: writes only the title column of the stored row.
   */
  async updateSessionMetadata(
    sessionId: string,
    updates: { title?: string }
  ): Promise<SessionMetadataUpdateResult> {
    const session = this.deps.getSession(sessionId);

    if (!session) {
      return this.updateInactiveSession(sessionId, updates);
    }

    return this.updateActiveSession(session, updates);
  }

  /**
   * Write a session's parent link. False when nothing was written: no such row, or a resume of an
   * inactive session is in progress. A failed save of an active session puts memory back and throws.
   */
  async setParentLink(
    sessionId: string,
    link: { parentSessionId: string; parentWorkerId: string }
  ): Promise<boolean> {
    const session = this.deps.getSession(sessionId);
    if (session) {
      await this.setActiveParentLink(session, link);
      return true;
    }

    // No `await` between this check and the `update()`: a resume starting in
    // that gap would read the row before the write.
    if (this.deps.isResumeInProgress(sessionId)) return false;
    if (!(await this.deps.sessionRepository.update(sessionId, link))) return false;
    await this.applyIfInMemory(sessionId, (resumed) => this.setActiveParentLink(resumed, link));
    return true;
  }

  private async setActiveParentLink(
    session: InternalSession,
    link: { parentSessionId: string; parentWorkerId: string }
  ): Promise<void> {
    const { parentSessionId, parentWorkerId } = session;
    Object.assign(session, link);
    try {
      await this.deps.persistSession(session);
    } catch (err) {
      Object.assign(session, { parentSessionId, parentWorkerId });
      throw err;
    }
    this.deps.getSessionLifecycleCallbacks()?.onSessionUpdated?.(this.deps.toPublicSession(session));
  }

  /**
   * Update worktreeId after an external branch change (e.g., detected by fs.watch).
   *
   * Unlike updateSessionMetadata, this does NOT call gitRenameBranch because
   * the branch has already changed in git. It only updates in-memory state,
   * persists, and broadcasts.
   */
  async syncBranchFromGit(
    sessionId: string,
    newBranch: string
  ): Promise<SessionMetadataUpdateResult> {
    const session = this.deps.getSession(sessionId);

    if (!session) {
      // For inactive sessions, update persistence directly
      return this.syncBranchForInactiveSession(sessionId, newBranch);
    }

    return this.syncBranchForActiveSession(session, newBranch);
  }

  private async syncBranchForActiveSession(
    session: InternalSession,
    newBranch: string
  ): Promise<SessionMetadataUpdateResult> {
    const sessionId = session.id;

    if (session.type !== 'worktree') {
      return { success: false, error: 'Can only sync branch for worktree sessions' };
    }

    if (session.worktreeId === newBranch) {
      return { success: true, branch: newBranch };
    }

    session.worktreeId = newBranch;

    // Update git-diff workers' base commit for the new branch
    try {
      await this.deps.updateGitDiffWorkersAfterBranchRename(sessionId);
    } catch (diffUpdateError) {
      logger.error(
        { sessionId, err: diffUpdateError },
        'Failed to update git-diff workers after branch sync'
      );
    }

    await this.deps.persistSession(session);

    // Broadcast session update via WebSocket
    this.deps.getSessionLifecycleCallbacks()?.onSessionUpdated?.(this.deps.toPublicSession(session));

    logger.info({ sessionId, newBranch }, 'Branch synced from git');

    return { success: true, branch: newBranch };
  }

  private async syncBranchForInactiveSession(
    sessionId: string,
    newBranch: string
  ): Promise<SessionMetadataUpdateResult> {
    const metadata = await this.deps.sessionRepository.findById(sessionId);
    if (!metadata) {
      return { success: false, error: 'session_not_found' };
    }

    if (metadata.type !== 'worktree') {
      return { success: false, error: 'Can only sync branch for worktree sessions' };
    }

    if (metadata.worktreeId === newBranch) {
      return { success: true, branch: newBranch };
    }

    // Git-diff workers persist a branch-agnostic base *spec* that re-resolves on
    // every diff, so a branch sync does NOT require recomputing or freezing a
    // base hash here. Leave each worker's spec unchanged.
    // No `await` between this check and the `update()`: a resume starting in
    // that gap would read the row before the write.
    if (this.deps.isResumeInProgress(sessionId)) {
      logger.info({ sessionId, newBranch }, 'Branch not synced: a resume of the session is in progress');
      return { success: false, error: 'session_lifecycle_busy' };
    }

    // One column only: writing back the row read above would undo whatever a
    // resume or a deletion did to it since.
    if (!(await this.deps.sessionRepository.update(sessionId, { worktreeId: newBranch }))) {
      return { success: false, error: 'session_not_found' };
    }
    await this.applyIfInMemory(sessionId, (session) => this.syncBranchForActiveSession(session, newBranch));

    logger.info({ sessionId, newBranch }, 'Branch synced from git (inactive session)');

    return { success: true, branch: newBranch };
  }

  private async updateInactiveSession(
    sessionId: string,
    updates: { title?: string }
  ): Promise<SessionMetadataUpdateResult> {
    const metadata = await this.deps.sessionRepository.findById(sessionId);
    if (!metadata) {
      return { success: false, error: 'session_not_found' };
    }

    if (updates.title === undefined) {
      return { success: true };
    }

    // No `await` between this check and the `update()`: a resume starting in
    // that gap would read the row before the write.
    if (this.deps.isResumeInProgress(sessionId)) {
      throw new SessionResumeInProgressError(sessionId);
    }

    if (!(await this.deps.sessionRepository.update(sessionId, { title: updates.title }))) {
      return { success: false, error: 'session_not_found' };
    }
    await this.applyIfInMemory(sessionId, (session) => this.updateActiveSession(session, updates));

    return { success: true, title: updates.title };
  }

  /**
   * A resume may have loaded the row before the write above; its next save from
   * memory would restore the old value.
   */
  private async applyIfInMemory(
    sessionId: string,
    apply: (session: InternalSession) => Promise<unknown>
  ): Promise<void> {
    const session = this.deps.getSession(sessionId);
    if (!session) return;

    try {
      await apply(session);
    } catch (err) {
      if (err instanceof SessionPausingError) {
        // The row already holds the edit.
        logger.info({ sessionId }, 'Edit not applied in memory: the session is pausing');
        return;
      }
      if (err instanceof SessionDeletingError) {
        logger.info({ sessionId }, 'Edit not applied in memory: the session is being deleted');
        return;
      }
      throw err;
    }
  }

  private async updateActiveSession(
    session: InternalSession,
    updates: { title?: string }
  ): Promise<SessionMetadataUpdateResult> {
    if (updates.title !== undefined) {
      session.title = updates.title;
    }

    await this.deps.persistSession(session);

    // Broadcast session update via WebSocket
    this.deps.getSessionLifecycleCallbacks()?.onSessionUpdated?.(this.deps.toPublicSession(session));

    return {
      success: true,
      title: updates.title,
    };
  }
}
