/**
 * Migration v58 tests -- `timers.fire_at`, the fire time of a one-shot timer (NULL = a repeating timer).
 */

import { describe, it, expect } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.js';
import { initializeDatabase, migrateToV58, LATEST_SCHEMA_VERSION } from '../connection.js';
import type { PragmaTableInfoRow } from './helpers/ddl-pin.js';

const TS = '2026-12-19T00:00:00.000Z';

/** A database at the real v57 shape: the latest schema with `fire_at` dropped, at user_version 57. */
async function v57Db(): Promise<Kysely<Database>> {
  const db = await initializeDatabase(':memory:');
  await sql`ALTER TABLE timers DROP COLUMN fire_at`.execute(db);
  await sql`PRAGMA user_version = 57`.execute(db);
  return db;
}

async function userVersion(db: Kysely<Database>): Promise<number | undefined> {
  return (await sql<{ user_version: number }>`PRAGMA user_version`.execute(db)).rows[0]?.user_version;
}

async function timerColumns(db: Kysely<Database>): Promise<PragmaTableInfoRow[]> {
  return (await sql.raw<PragmaTableInfoRow>('PRAGMA table_info(timers)').execute(db)).rows;
}

async function insertIntervalRowRaw(db: Kysely<Database>, id: string): Promise<void> {
  // Raw SQL: at the v57 shape the typed column does not exist yet.
  await sql`
    INSERT INTO timers (id, session_id, worker_id, interval_seconds, action, created_at)
    VALUES (${id}, 'session-1', 'worker-1', 60, 'check', ${TS})
  `.execute(db);
}

describe('migration v58 (timers.fire_at)', () => {
  it('the v57 fixture really lacks the column', async () => {
    const db = await v57Db();
    try {
      expect((await timerColumns(db)).map((c) => c.name)).not.toContain('fire_at');
      expect(await userVersion(db)).toBe(57);
    } finally {
      await db.destroy();
    }
  });

  it('adds exactly one nullable TEXT column with no default, and stamps the version', async () => {
    const db = await v57Db();
    try {
      const before = (await timerColumns(db)).map((c) => c.name);

      await migrateToV58(db);

      const after = await timerColumns(db);
      expect(after.map((c) => c.name)).toEqual([...before, 'fire_at']);
      const fireAt = after.find((c) => c.name === 'fire_at')!;
      expect([fireAt.type, fireAt.notnull, fireAt.dflt_value, fireAt.pk]).toEqual(['TEXT', 0, null, 0]);
      expect(await userVersion(db)).toBe(58);
    } finally {
      await db.destroy();
    }
  });

  it('an existing row is untouched and reads fire_at NULL', async () => {
    const db = await v57Db();
    try {
      await insertIntervalRowRaw(db, 'timer-1');

      await migrateToV58(db);

      const row = await db.selectFrom('timers').selectAll().where('id', '=', 'timer-1').executeTakeFirstOrThrow();
      expect(row.fire_at).toBeNull();
      expect(row.interval_seconds).toBe(60);
      expect(row.backoff_factor).toBe(1);
      expect(row.max_interval_seconds).toBe(86400);
    } finally {
      await db.destroy();
    }
  });

  it('a fresh database lands on the latest version with the column', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(58);
    const db = await initializeDatabase(':memory:');
    try {
      expect((await timerColumns(db)).map((c) => c.name)).toContain('fire_at');
      expect(await userVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      await db.destroy();
    }
  });
});
