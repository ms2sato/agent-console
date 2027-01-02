/**
 * Test-double SessionRepository over a single JSON file. Production uses
 * `SqliteSessionRepository` (injected in `app-context.ts`); this class is kept
 * under `src/repositories` because integration tests import it via the package
 * path. It is not a production fallback.
 */
import { promises as fsPromises } from 'fs';
import * as crypto from 'crypto';
import type { Kysely } from 'kysely';
import type { PersistedSession, SessionPause, PauseOrigin } from './persisted-types.js';
import type { Database } from '../database/schema.js';
import type { SessionRepository, SessionRef, SessionUpdateFields } from './session-repository.js';
import { createLogger } from '../lib/logger.js';
import { isErrnoException } from '../lib/type-guards.js';

const logger = createLogger('json-session-repository');

/**
 * Write data to a file atomically using a unique temporary file.
 * Uses PID + random bytes to ensure uniqueness across concurrent writes.
 */
async function atomicWrite(filePath: string, data: string): Promise<void> {
  // Use unique temp file per write operation to prevent race conditions
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  const tempPath = `${filePath}.${uniqueSuffix}.tmp`;

  try {
    await fsPromises.writeFile(tempPath, data, 'utf-8');
    await fsPromises.rename(tempPath, filePath);
  } catch (error) {
    // Clean up temp file on failure
    try {
      await fsPromises.unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

/**
 * Safely read and parse JSON from a file.
 * Returns the default value if the file doesn't exist or parsing fails.
 */
async function safeRead<T>(filePath: string, defaultValue: T): Promise<T> {
  try {
    const content = await fsPromises.readFile(filePath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) {
      logger.error({ err: error, filePath }, 'Failed to read file');
    }
  }
  return defaultValue;
}

/** No stored session holds an origin without a pause time. */
function withoutStrayOrigin(session: PersistedSession): PersistedSession {
  return session.pausedAt ? session : { ...session, pausedOrigin: undefined };
}

/**
 * JSON file-based implementation of SessionRepository.
 * Stores sessions as a JSON array in a single file.
 */
export class JsonSessionRepository implements SessionRepository {
  constructor(private readonly filePath: string) {}

  async findAll(): Promise<PersistedSession[]> {
    return await safeRead<PersistedSession[]>(this.filePath, []);
  }

  async findById(id: string): Promise<PersistedSession | null> {
    const sessions = await this.findAll();
    return sessions.find((s) => s.id === id) ?? null;
  }

  async findByServerPid(pid: number): Promise<PersistedSession[]> {
    const sessions = await this.findAll();
    return sessions.filter((s) => s.serverPid === pid);
  }

  // `_executor` on save / saveAll / delete is accepted and ignored: a JSON file has no database handle to run on.
  async save(session: PersistedSession, _executor?: Kysely<Database>): Promise<void> {
    const sessions = await this.findAll();
    const index = sessions.findIndex((s) => s.id === session.id);

    const stored = withoutStrayOrigin(session);
    if (index >= 0) {
      sessions[index] = stored;
    } else {
      sessions.push(stored);
    }

    await atomicWrite(this.filePath, JSON.stringify(sessions, null, 2));
  }

  async saveAll(sessions: PersistedSession[], _executor?: Kysely<Database>): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(sessions.map(withoutStrayOrigin), null, 2));
  }

  async delete(id: string, _executor?: Kysely<Database>): Promise<void> {
    const sessions = await this.findAll();
    const filtered = sessions.filter((s) => s.id !== id);
    await atomicWrite(this.filePath, JSON.stringify(filtered, null, 2));
  }

  // A JSON file has no conditional write: the comparison and the write use one
  // read of the file, as every write of this repository does.
  async restorePause(id: string, foundPausedAt: string | null, pause: SessionPause): Promise<boolean> {
    const sessions = await this.findAll();
    const index = sessions.findIndex((s) => s.id === id);
    if (index < 0) return false;

    const row = sessions[index];
    const restorable = !row.pausedAt || row.pausedAt === foundPausedAt;
    sessions[index] = {
      ...row,
      serverPid: undefined,
      ...(restorable && { pausedAt: pause.pausedAt, pausedOrigin: pause.origin ?? undefined }),
    };
    await atomicWrite(this.filePath, JSON.stringify(sessions, null, 2));
    return true;
  }

  async setPauseOrigin(id: string, pausedAt: string, origin: PauseOrigin): Promise<boolean> {
    const sessions = await this.findAll();
    const index = sessions.findIndex((s) => s.id === id && s.pausedAt === pausedAt);
    if (index < 0) return false;

    sessions[index] = { ...sessions[index], pausedOrigin: origin };
    await atomicWrite(this.filePath, JSON.stringify(sessions, null, 2));
    return true;
  }

  async update(id: string, updates: SessionUpdateFields): Promise<boolean> {
    const sessions = await this.findAll();
    const index = sessions.findIndex((s) => s.id === id);

    if (index < 0) {
      return false;
    }

    // Apply only the supported update fields explicitly
    const existing = sessions[index];
    const updated = { ...existing };

    if (updates.serverPid !== undefined) {
      updated.serverPid = updates.serverPid ?? undefined;
    }
    if (updates.title !== undefined) {
      updated.title = updates.title ?? undefined;
    }
    if (updates.initialPrompt !== undefined) {
      updated.initialPrompt = updates.initialPrompt ?? undefined;
    }
    if (updates.locationPath !== undefined) {
      updated.locationPath = updates.locationPath;
    }
    // worktreeId is only valid for worktree sessions
    if (updates.worktreeId !== undefined && existing.type === 'worktree') {
      (updated as typeof existing).worktreeId = updates.worktreeId;
    }
    if (updates.pause !== undefined) {
      updated.pausedAt = updates.pause?.pausedAt;
      updated.pausedOrigin = updates.pause?.origin ?? undefined;
    }
    if (updates.recoveryState !== undefined) {
      updated.recoveryState = updates.recoveryState;
    }
    if (updates.orphanedAt !== undefined) {
      updated.orphanedAt = updates.orphanedAt ?? undefined;
    }
    if (updates.orphanedReason !== undefined) {
      updated.orphanedReason = updates.orphanedReason ?? undefined;
    }
    if (updates.parentSessionId !== undefined) {
      updated.parentSessionId = updates.parentSessionId;
    }
    if (updates.parentWorkerId !== undefined) {
      updated.parentWorkerId = updates.parentWorkerId;
    }

    sessions[index] = updated;
    await atomicWrite(this.filePath, JSON.stringify(sessions, null, 2));
    return true;
  }

  /**
   * The id, title and worktree id of every persisted session row that
   * references the repository, no worker join and no hydration (this
   * implementation has neither to begin with). Callers: the unregister in-use
   * gate and the bootstrap's adoption of a session by branch.
   */
  async findSessionRefsByRepositoryId(
    repositoryId: string,
  ): Promise<Array<{ id: string; title: string | null; worktreeId: string | null }>> {
    const sessions = await this.findAll();
    return sessions
      .filter((s) => s.type === 'worktree' && s.repositoryId === repositoryId)
      .map((s) => ({ id: s.id, title: s.title ?? null, worktreeId: s.type === 'worktree' ? s.worktreeId : null }));
  }

  async findPaused(): Promise<PersistedSession[]> {
    const sessions = await this.findAll();
    // Exclude orphaned sessions even though they also have serverPid = null.
    // Legacy rows without `recoveryState` are treated as healthy.
    return sessions.filter(
      (s) =>
        (s.serverPid === null || s.serverPid === undefined) &&
        s.recoveryState !== 'orphaned'
    );
  }

  // JSON rows never throw `DataIntegrityError` -- `findAll()` never skips
  // one -- so "unreadable" is vacuous for this backend; the mapping below
  // only carries findAll()'s own rows through.
  async findAllSessionRefs(): Promise<SessionRef[]> {
    const sessions = await this.findAll();
    return sessions.map((s) => ({
      id: s.id,
      title: s.title ?? null,
      repositoryId: s.type === 'worktree' ? s.repositoryId : null,
      locationPath: s.locationPath,
      createdBy: s.createdBy ?? null,
      recoveryState: s.recoveryState ?? null,
      orphanedReason: s.orphanedReason ?? null,
    }));
  }
}
