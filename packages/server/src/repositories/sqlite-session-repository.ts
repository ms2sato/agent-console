import { type Kysely, type Transaction, sql } from 'kysely';
import type { SessionRepository, SessionRef, SessionUpdateFields } from './session-repository.js';
import type { PauseOrigin, PersistedSession, SessionPause } from './persisted-types.js';
import type { Database, Session } from '../database/schema.js';
import { createLogger } from '../lib/logger.js';
import {
  toSessionRow,
  toWorkerRow,
  toPersistedWorker,
  toPersistedSession,
  DataIntegrityError,
} from '../database/mappers.js';
import { conflictUpdateSet } from './conflict-update-set.js';

const logger = createLogger('sqlite-session-repository');

/**
 * The data-scope slug every repository-scope worktree session row records,
 * read from the claim columns only: no `workers` join and no `hydrate`, so a
 * session `findAll()` skips as corrupted still reports where its data lives.
 * Not part of `SessionRepository`: one caller (the unregister claim read).
 */
export async function listSessionDataScopeSlugs(
  db: Kysely<Database>,
): Promise<Array<{ repositoryId: string; slug: string }>> {
  const rows = await db
    .selectFrom('sessions')
    .where('type', '=', 'worktree')
    .where('data_scope', '=', 'repository')
    .where('repository_id', 'is not', null)
    .where('data_scope_slug', 'is not', null)
    .select(['repository_id', 'data_scope_slug'])
    .execute();
  const result: Array<{ repositoryId: string; slug: string }> = [];
  for (const row of rows) {
    if (row.repository_id === null || row.data_scope_slug === null) continue;
    result.push({ repositoryId: row.repository_id, slug: row.data_scope_slug });
  }
  return result;
}

export class SqliteSessionRepository implements SessionRepository {
  constructor(private db: Kysely<Database>) {}

  async findAll(): Promise<PersistedSession[]> {
    const sessions = await this.db
      .selectFrom('sessions')
      .selectAll()
      .execute();

    // Load workers for each session, skipping corrupted sessions
    const results: PersistedSession[] = [];
    for (const s of sessions) {
      try {
        results.push(await this.hydrate(s));
      } catch (error) {
        if (error instanceof DataIntegrityError) {
          logger.warn({ sessionId: s.id, err: error }, 'Skipping corrupted session');
          continue;
        }
        throw error;
      }
    }
    return results;
  }

  async findById(id: string): Promise<PersistedSession | null> {
    const session = await this.db
      .selectFrom('sessions')
      .where('id', '=', id)
      .selectAll()
      .executeTakeFirst();

    return session ? this.hydrate(session) : null;
  }

  async findByServerPid(pid: number): Promise<PersistedSession[]> {
    const sessions = await this.db
      .selectFrom('sessions')
      .where('server_pid', '=', pid)
      .selectAll()
      .execute();

    return Promise.all(sessions.map((s) => this.hydrate(s)));
  }

  async save(session: PersistedSession, executor?: Kysely<Database>): Promise<void> {
    await this.runInTransaction(executor, async (trx) => {
      await this.upsertSessionInTrx(trx, session);
    });

    logger.debug({ sessionId: session.id }, 'Session saved');
  }

  async saveAll(sessions: PersistedSession[], executor?: Kysely<Database>): Promise<void> {
    await this.runInTransaction(executor, async (trx) => {
      for (const session of sessions) {
        await this.upsertSessionInTrx(trx, session);
      }

      // Delete sessions no longer present in the input set. This must run
      // LAST, after every upsert above, and must be scoped by id (never a
      // delete-all-then-reinsert) -- a session id absent from the input set
      // is removed together with its dependents via the ordinary FK
      // cascade, which is the correct semantics for "this session is gone".
      // A blanket DELETE FROM sessions followed by re-insert would cascade
      // through every FK referencing sessions(id) -- workers,
      // inbound_event_notifications, repository_orchestrator_sessions, and
      // the dead single-session column on repositories (see its own
      // deadness guard test) -- wiping rows this method never re-creates.
      // Never implemented as delete-all + re-insert.
      // Order-independent by construction: `ids` is a fixed snapshot of this
      // call's input, so a session present in `sessions` can never also
      // match this NOT IN predicate, regardless of where this delete sits
      // relative to the upserts above. If `ids`'s derivation is ever changed
      // to a live/dynamic query (e.g. a subquery against another table),
      // re-verify this invariant and add an ordering test then.
      const ids = sessions.map((s) => s.id);
      if (ids.length > 0) {
        await trx.deleteFrom('sessions').where('id', 'not in', ids).execute();
      } else {
        await trx.deleteFrom('sessions').execute();
      }
    });

    logger.debug({ count: sessions.length }, 'All sessions saved');
  }

  /**
   * Runs `run` inside a transaction. When the caller already holds one (its
   * `executor` is a `Transaction`), `run` joins it: Kysely rejects a nested
   * `transaction()` on a `Transaction` ("calling the transaction method for a
   * Transaction is not supported"), so the discriminant is the runtime
   * `isTransaction` flag and the cast below is the one place the subclass is
   * named.
   */
  private async runInTransaction(
    executor: Kysely<Database> | undefined,
    run: (trx: Transaction<Database>) => Promise<void>
  ): Promise<void> {
    if (executor?.isTransaction) {
      await run(executor as Transaction<Database>);
      return;
    }
    await (executor ?? this.db).transaction().execute(run);
  }

  private async upsertSessionInTrx(
    trx: Transaction<Database>,
    session: PersistedSession
  ): Promise<void> {
    // Upsert session
    const sessionRow = toSessionRow(session);

    await trx
      .insertInto('sessions')
      .values(sessionRow)
      .onConflict((oc) =>
        oc.column('id').doUpdateSet(
          conflictUpdateSet(sessionRow, ['id', 'created_at', 'created_by'] as const)
        )
      )
      .execute();

    // Upsert workers. `id` and `created_at` are immutable; every other
    // column -- including the type-discriminant ones (embedded_agent_id,
    // sdk_session_id, etc.) that toWorkerRow now sets explicitly on every
    // branch -- is written back on conflict, because conflictUpdateSet
    // derives the update set from the row itself. See
    // conflict-update-set.ts for why this matters: a worker restart that
    // flips `type` (e.g. 'agent' -> 'embedded-agent' on the same worker id)
    // needs every type-discriminant column reset, not just the ones a
    // hand-written list happened to include.
    for (const worker of session.workers) {
      const workerRow = toWorkerRow(worker, session.id);
      await trx
        .insertInto('workers')
        .values(workerRow)
        .onConflict((oc) =>
          oc.column('id').doUpdateSet(
            conflictUpdateSet(workerRow, ['id', 'created_at'] as const)
          )
        )
        .execute();
    }

    // Delete orphaned workers (workers no longer in the session)
    const currentWorkerIds = session.workers.map((w) => w.id);
    if (currentWorkerIds.length > 0) {
      await trx
        .deleteFrom('workers')
        .where('session_id', '=', session.id)
        .where('id', 'not in', currentWorkerIds)
        .execute();
    } else {
      // If no workers, delete all workers for this session
      await trx.deleteFrom('workers').where('session_id', '=', session.id).execute();
    }
  }

  async delete(id: string, executor?: Kysely<Database>): Promise<void> {
    // Workers are deleted automatically via CASCADE
    const db = executor ?? this.db;
    await db.deleteFrom('sessions').where('id', '=', id).execute();
    logger.debug({ sessionId: id }, 'Session deleted');
  }

  async restorePause(id: string, foundPausedAt: string | null, pause: SessionPause): Promise<boolean> {
    // One statement: a pause written between a read and a write would be lost.
    // Both CASE expressions see the row as it was before this update.
    const restorable =
      foundPausedAt === null
        ? sql<boolean>`paused_at IS NULL`
        : sql<boolean>`paused_at IS NULL OR paused_at = ${foundPausedAt}`;
    const result = await this.db
      .updateTable('sessions')
      .set({
        updated_at: new Date().toISOString(),
        server_pid: null,
        paused_at: sql<string>`CASE WHEN ${restorable} THEN ${pause.pausedAt} ELSE paused_at END`,
        paused_origin: sql<PauseOrigin | null>`CASE WHEN ${restorable} THEN ${pause.origin} ELSE paused_origin END`,
      })
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  async setPauseOrigin(id: string, pausedAt: string, origin: PauseOrigin): Promise<boolean> {
    const result = await this.db
      .updateTable('sessions')
      .set({ updated_at: new Date().toISOString(), paused_origin: origin })
      .where('id', '=', id)
      .where('paused_at', '=', pausedAt)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  async update(id: string, updates: SessionUpdateFields): Promise<boolean> {
    const now = new Date().toISOString();

    // Build update object from provided fields
    const updateValues: Record<string, unknown> = {
      updated_at: now,
    };

    // Map SessionUpdateFields to database column names
    if (updates.serverPid !== undefined) {
      updateValues.server_pid = updates.serverPid ?? null;
    }
    if (updates.title !== undefined) {
      updateValues.title = updates.title ?? null;
    }
    if (updates.initialPrompt !== undefined) {
      updateValues.initial_prompt = updates.initialPrompt ?? null;
    }
    if (updates.locationPath !== undefined) {
      updateValues.location_path = updates.locationPath;
    }
    // worktreeId is only valid for worktree sessions
    if (updates.worktreeId !== undefined) {
      updateValues.worktree_id = updates.worktreeId;
    }
    if (updates.pause !== undefined) {
      updateValues.paused_at = updates.pause?.pausedAt ?? null;
      updateValues.paused_origin = updates.pause?.origin ?? null;
    }
    if (updates.recoveryState !== undefined) {
      updateValues.recovery_state = updates.recoveryState;
    }
    if (updates.orphanedAt !== undefined) {
      updateValues.orphaned_at = updates.orphanedAt ?? null;
    }
    if (updates.orphanedReason !== undefined) {
      updateValues.orphaned_reason = updates.orphanedReason ?? null;
    }
    if (updates.parentSessionId !== undefined) {
      updateValues.parent_session_id = updates.parentSessionId;
    }
    if (updates.parentWorkerId !== undefined) {
      updateValues.parent_worker_id = updates.parentWorkerId;
    }

    const result = await this.db
      .updateTable('sessions')
      .set(updateValues)
      .where('id', '=', id)
      .executeTakeFirst();

    const updated = result.numUpdatedRows > 0n;
    if (updated) {
      logger.debug({ sessionId: id, updates: Object.keys(updateValues) }, 'Session updated');
    }
    return updated;
  }

  /**
   * The id, title and worktree id of every persisted session row that
   * references the repository, read from the `id`, `title`, `worktree_id` and
   * `repository_id` columns only: no worker join and no hydration, so a row
   * `findAll()` skips as corrupted is still returned. Callers: the unregister
   * in-use gate and the bootstrap's adoption of a session by branch.
   */
  async findSessionRefsByRepositoryId(
    repositoryId: string,
  ): Promise<Array<{ id: string; title: string | null; worktreeId: string | null }>> {
    const rows = await this.db
      .selectFrom('sessions')
      .where('repository_id', '=', repositoryId)
      .select(['id', 'title', 'worktree_id'])
      .execute();
    return rows.map((row) => ({ id: row.id, title: row.title, worktreeId: row.worktree_id }));
  }

  async findPaused(): Promise<PersistedSession[]> {
    // Orphaned sessions also have server_pid = null (set during orphan
    // detection) but must not be surfaced as paused. Filter them out here so
    // that `/api/sessions/paused` and resume flows see only healthy rows.
    // Legacy rows without `recovery_state` are treated as healthy.
    const sessions = await this.db
      .selectFrom('sessions')
      .where('server_pid', 'is', null)
      .where((eb) =>
        eb.or([
          eb('recovery_state', '=', 'healthy'),
          eb('recovery_state', 'is', null),
        ])
      )
      .selectAll()
      .execute();

    // Load workers for each session, skipping corrupted sessions
    const results: PersistedSession[] = [];
    for (const s of sessions) {
      try {
        results.push(await this.hydrate(s));
      } catch (error) {
        if (error instanceof DataIntegrityError) {
          logger.warn({ sessionId: s.id, err: error }, 'Skipping corrupted paused session');
          continue;
        }
        throw error;
      }
    }
    return results;
  }

  async findAllSessionRefs(): Promise<SessionRef[]> {
    const rows = await this.db
      .selectFrom('sessions')
      .select(['id', 'title', 'repository_id', 'location_path', 'created_by', 'recovery_state', 'orphaned_reason'])
      .execute();
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      repositoryId: r.repository_id,
      locationPath: r.location_path,
      createdBy: r.created_by,
      recoveryState: r.recovery_state,
      orphanedReason: r.orphaned_reason,
    }));
  }

  // ========== Private Helper Methods ==========

  private async hydrate(session: Session): Promise<PersistedSession> {
    const workers = await this.db
      .selectFrom('workers')
      .where('session_id', '=', session.id)
      .selectAll()
      .execute();

    const persistedWorkers = workers.map((w) => toPersistedWorker(w));

    return toPersistedSession(session, persistedWorkers);
  }
}
