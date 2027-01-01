import type { Kysely } from 'kysely';
import type { PauseOrigin, PersistedSession, SessionPause } from './persisted-types.js';
import type { Database } from '../database/schema.js';

/**
 * Supported fields for partial session updates.
 * This is stricter than Partial<PersistedSession> to prevent silent field ignoring.
 * Only these fields are supported by the update() method:
 * - serverPid: Update server ownership (null = paused, number = owned by server)
 * - title: Update session title
 * - initialPrompt: Update initial prompt
 * - locationPath: Update session location path
 * - worktreeId: Update worktree ID (only valid for worktree sessions)
 * - pause: Write the pause time and who paused together, or null to clear both
 * - recoveryState: Update session recovery state
 * - orphanedAt: Update orphaned timestamp
 * - orphanedReason: Update orphaned reason code
 * - parentSessionId / parentWorkerId: Update the link to the parent session
 *
 * Every implementation of SessionRepository.update() must handle every field
 * in this interface. Each repository's test suite includes a fixture typed
 * `satisfies Required<SessionUpdateFields>` that fails to compile when a
 * field is added here without also updating the fixture — a structural
 * guard (not just this comment) against a field silently landing in one
 * backend's update() but not another's.
 */
export interface SessionUpdateFields {
  serverPid?: number | null;
  title?: string | null;
  initialPrompt?: string | null;
  locationPath?: string;
  worktreeId?: string;
  pause?: SessionPause | null;
  /** Session recovery state. See docs/design/session-data-path.md. */
  recoveryState?: 'healthy' | 'orphaned';
  /** Unix epoch ms when marked orphaned. Null to clear. */
  orphanedAt?: number | null;
  /** Machine-readable orphan reason code. Null to clear. */
  orphanedReason?: string | null;
  parentSessionId?: string;
  parentWorkerId?: string;
}

/**
 * Repository interface for persisting sessions.
 * Provides an abstraction layer for session storage operations.
 */
export interface SessionRepository {
  /**
   * Retrieve all persisted sessions.
   */
  findAll(): Promise<PersistedSession[]>;

  /**
   * Find a session by its ID.
   * @param id - The session ID to search for
   * @returns The session if found, null otherwise
   */
  findById(id: string): Promise<PersistedSession | null>;

  /**
   * Find all sessions created by a specific server process.
   * Used for cleanup when a server restarts.
   * @param pid - The server process ID
   * @returns Array of sessions belonging to the specified server
   */
  findByServerPid(pid: number): Promise<PersistedSession[]>;

  /**
   * Save a single session.
   * Creates a new session or updates an existing one with the same ID.
   * @param session - The session to save
   * @param executor - Optional handle the statement runs on. Omitted: the shared
   *   connection. A `Transaction<Database>` is a `Kysely<Database>`
   *   (`kysely.d.ts:409`, `class Transaction<DB> extends Kysely<DB>`), so a caller
   *   holding one passes it here to make this write part of its transaction.
   */
  save(session: PersistedSession, executor?: Kysely<Database>): Promise<void>;

  /**
   * Persists exactly this set: sessions in the set are upserted (their
   * `created_at` and every row in another table that references them are
   * preserved); sessions not in the set are deleted with their dependents.
   * Never implemented as delete-all + re-insert.
   * @param sessions - The sessions to save
   * @param executor - Optional handle the statement runs on. Omitted: the shared
   *   connection. A `Transaction<Database>` is a `Kysely<Database>`
   *   (`kysely.d.ts:409`, `class Transaction<DB> extends Kysely<DB>`), so a caller
   *   holding one passes it here to make this write part of its transaction.
   */
  saveAll(sessions: PersistedSession[], executor?: Kysely<Database>): Promise<void>;

  /**
   * Delete a session by its ID.
   * @param id - The session ID to delete
   * @param executor - Optional handle the statement runs on. Omitted: the shared
   *   connection. A `Transaction<Database>` is a `Kysely<Database>`
   *   (`kysely.d.ts:409`, `class Transaction<DB> extends Kysely<DB>`), so a caller
   *   holding one passes it here to make this write part of its transaction.
   */
  delete(id: string, executor?: Kysely<Database>): Promise<void>;

  /**
   * Update specific fields of a session without replacing the entire session.
   * Only supports fields defined in SessionUpdateFields:
   * - serverPid, title, initialPrompt, locationPath, worktreeId,
   *   pause, recoveryState, orphanedAt, orphanedReason, parentSessionId,
   *   parentWorkerId
   * @param id - The session ID to update
   * @param updates - Fields to update (must be from SessionUpdateFields)
   * @returns true if session was found and updated, false if not found
   */
  update(id: string, updates: SessionUpdateFields): Promise<boolean>;

  /**
   * For a resume that is rolled back: leave the row without an owner
   * (`serverPid` null) and write `pause`, unless the row holds a pause other
   * than the one with `foundPausedAt`. That one was made meanwhile and keeps
   * its time and origin. The comparison and the write are one operation.
   *
   * @param foundPausedAt - The pause time the resume found, null if it found none
   * @returns False if there is no such session
   */
  restorePause(id: string, foundPausedAt: string | null, pause: SessionPause): Promise<boolean>;

  /**
   * Change who paused a session, only while its row still holds the pause made at `pausedAt`. Nothing else
   * of the pause changes. False when no row holds that pause.
   */
  setPauseOrigin(id: string, pausedAt: string, origin: PauseOrigin): Promise<boolean>;

  /**
   * Find all paused sessions (those with serverPid = null).
   * Paused sessions are not actively managed by any server instance.
   *
   * Sessions with `recoveryState === 'orphaned'` are EXCLUDED even though they
   * also have `serverPid = null` — they are surfaced via separate routes and
   * must never be offered for auto-resume. Legacy rows without
   * `recoveryState` are treated as healthy and included.
   *
   * @returns Array of paused, healthy sessions (orphans excluded)
   */
  findPaused(): Promise<PersistedSession[]>;

  /**
   * Every session row's identifying columns, with NO worker join and NO
   * hydration -- so a row `findAll()` skips because hydration throws
   * `DataIntegrityError` is still reported here. The reader behind
   * `recordSessionsNeedingAttention`: it needs to know a row exists and
   * what it claims about itself, independent of whether the row can be
   * fully hydrated.
   */
  findAllSessionRefs(): Promise<SessionRef[]>;

  /**
   * The id, title and worktree id (the branch) of every persisted session row
   * that references the repository, read from the `id`, `title`, `worktree_id`
   * and `repository_id` columns only: no worker join and no hydration, so a
   * row `findAll()` skips as corrupted is still returned. Callers: the
   * unregister in-use gate and the bootstrap's adoption of a session by branch.
   */
  findSessionRefsByRepositoryId(
    repositoryId: string,
  ): Promise<Array<{ id: string; title: string | null; worktreeId: string | null }>>;
}

/**
 * A session row's identity and attention-relevant columns, read without
 * hydration (no worker join, no `DataIntegrityError` risk). See
 * {@link SessionRepository.findAllSessionRefs}.
 */
export interface SessionRef {
  id: string;
  title: string | null;
  repositoryId: string | null;
  locationPath: string;
  createdBy: string | null;
  recoveryState: string | null;
  orphanedReason: string | null;
}
