/**
 * Migration v60 tests -- `conditional_wakeups`, the persisted form of a conditional wakeup.
 */

import { describe, it, expect } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.js';
import { initializeDatabase, migrateToV60, LATEST_SCHEMA_VERSION } from '../connection.js';
import type { PragmaTableInfoRow } from './helpers/ddl-pin.js';

const TS = '2026-12-26T00:00:00.000Z';
const TABLE = 'conditional_wakeups';
const INDEX = 'idx_conditional_wakeups_session_id';

/** A database at the real v59 shape: the latest schema without the new table, at user_version 59. */
async function v59Db(): Promise<Kysely<Database>> {
  const db = await initializeDatabase(':memory:');
  await sql`DROP TABLE conditional_wakeups`.execute(db);
  await sql`PRAGMA user_version = 59`.execute(db);
  return db;
}

async function userVersion(db: Kysely<Database>): Promise<number | undefined> {
  return (await sql<{ user_version: number }>`PRAGMA user_version`.execute(db)).rows[0]?.user_version;
}

async function columns(db: Kysely<Database>): Promise<PragmaTableInfoRow[]> {
  return (await sql.raw<PragmaTableInfoRow>(`PRAGMA table_info(${TABLE})`).execute(db)).rows;
}

async function tableExists(db: Kysely<Database>): Promise<boolean> {
  const rows = (await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${TABLE}`.execute(db)).rows;
  return rows.length === 1;
}

describe('migration v60 (conditional_wakeups)', () => {
  it('the v59 fixture really lacks the table', async () => {
    const db = await v59Db();
    try {
      expect(await tableExists(db)).toBe(false);
      expect(await userVersion(db)).toBe(59);
    } finally {
      await db.destroy();
    }
  });

  it('creates exactly the columns of the approved DDL and stamps the version', async () => {
    const db = await v59Db();
    try {
      await migrateToV60(db);

      const cols = (await columns(db)).map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk]);
      expect(cols).toEqual([
        ['id', 'TEXT', 0, null, 1],
        ['session_id', 'TEXT', 1, null, 0],
        ['worker_id', 'TEXT', 1, null, 0],
        ['interval_seconds', 'INTEGER', 1, null, 0],
        ['condition_script', 'TEXT', 1, null, 0],
        ['on_true_message', 'TEXT', 1, null, 0],
        ['timeout_seconds', 'INTEGER', 0, null, 0],
        ['on_timeout_message', 'TEXT', 0, null, 0],
        ['timeout_deadline_at', 'TEXT', 0, null, 0],
        ['timeout_remaining_ms', 'INTEGER', 0, null, 0],
        ['request_username', 'TEXT', 0, null, 0],
        ['created_at', 'TEXT', 1, null, 0],
      ]);
      expect(await userVersion(db)).toBe(60);
    } finally {
      await db.destroy();
    }
  });

  it('indexes session_id and deletes the rows with their session', async () => {
    const db = await v59Db();
    try {
      await migrateToV60(db);

      const indexColumns = (await sql<{ name: string }>`SELECT name FROM pragma_index_info(${INDEX}) ORDER BY seqno`.execute(db)).rows;
      expect(indexColumns.map((c) => c.name)).toEqual(['session_id']);
      const keys = (await sql<{ table: string; from: string; to: string; on_delete: string }>`SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(${TABLE})`.execute(db)).rows;
      expect(keys).toEqual([{ table: 'sessions', from: 'session_id', to: 'id', on_delete: 'CASCADE' }]);

      await db
        .insertInto('sessions')
        .values({ id: 's1', type: 'quick', location_path: '/tmp/s1', created_at: TS, updated_at: TS })
        .execute();
      await sql`INSERT INTO conditional_wakeups (id, session_id, worker_id, interval_seconds, condition_script, on_true_message, created_at)
        VALUES ('wk-1', 's1', 'w1', 30, 'true', 'done', ${TS})`.execute(db);
      await db.deleteFrom('sessions').where('id', '=', 's1').execute();
      expect((await db.selectFrom('conditional_wakeups').selectAll().execute())).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  it('a failure after the table is created rolls everything back to v59, and a rerun succeeds', async () => {
    const db = await v59Db();
    try {
      // A view that holds the index's name: CREATE TABLE runs first, then CREATE INDEX fails.
      await sql.raw(`CREATE VIEW ${INDEX} AS SELECT id FROM repositories`).execute(db);

      await expect(migrateToV60(db)).rejects.toThrow();

      expect(await tableExists(db)).toBe(false);
      expect(await userVersion(db)).toBe(59);

      await sql.raw(`DROP VIEW ${INDEX}`).execute(db);
      await migrateToV60(db);
      expect(await tableExists(db)).toBe(true);
      expect(await userVersion(db)).toBe(60);
    } finally {
      await db.destroy();
    }
  });

  it('a fresh database lands on the latest version with the table', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(60);
    const db = await initializeDatabase(':memory:');
    try {
      expect(await tableExists(db)).toBe(true);
      expect(await userVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      await db.destroy();
    }
  });
});
