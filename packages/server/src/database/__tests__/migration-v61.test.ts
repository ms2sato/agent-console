/**
 * Migration v61 tests -- `sessions.paused_origin`, who paused a session.
 */

import { describe, it, expect } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.js';
import { initializeDatabase, migrateToV61, LATEST_SCHEMA_VERSION } from '../connection.js';
import type { PragmaTableInfoRow } from './helpers/ddl-pin.js';

const TS = '2026-12-31T00:00:00.000Z';

/** A database at the real v60 shape: the latest schema without the new column, at user_version 60. */
async function v60Db(): Promise<Kysely<Database>> {
  const db = await initializeDatabase(':memory:');
  await sql`ALTER TABLE sessions DROP COLUMN paused_origin`.execute(db);
  await sql`PRAGMA user_version = 60`.execute(db);
  return db;
}

async function userVersion(db: Kysely<Database>): Promise<number | undefined> {
  return (await sql<{ user_version: number }>`PRAGMA user_version`.execute(db)).rows[0]?.user_version;
}

async function originColumn(db: Kysely<Database>): Promise<PragmaTableInfoRow | undefined> {
  const rows = (await sql.raw<PragmaTableInfoRow>('PRAGMA table_info(sessions)').execute(db)).rows;
  return rows.find((column) => column.name === 'paused_origin');
}

describe('migration v61 (sessions.paused_origin)', () => {
  it('the v60 fixture really lacks the column', async () => {
    const db = await v60Db();
    try {
      expect(await originColumn(db)).toBeUndefined();
      expect(await userVersion(db)).toBe(60);
    } finally {
      await db.destroy();
    }
  });

  it('adds a nullable text column, keeps the existing rows with null and stamps the version', async () => {
    const db = await v60Db();
    try {
      await sql`INSERT INTO sessions (id, type, location_path, created_at, updated_at, paused_at)
        VALUES ('s1', 'quick', '/tmp/s1', ${TS}, ${TS}, ${TS}), ('s2', 'quick', '/tmp/s2', ${TS}, ${TS}, NULL)`.execute(db);

      await migrateToV61(db);

      expect(await originColumn(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 });
      const rows = await db.selectFrom('sessions').select(['id', 'paused_at', 'paused_origin']).orderBy('id').execute();
      expect(rows).toEqual([
        { id: 's1', paused_at: TS, paused_origin: null },
        { id: 's2', paused_at: null, paused_origin: null },
      ]);
      expect(await userVersion(db)).toBe(61);
    } finally {
      await db.destroy();
    }
  });

  it('a fresh database lands on the latest version with the column', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(61);
    const db = await initializeDatabase(':memory:');
    try {
      expect(await originColumn(db)).toBeDefined();
      expect(await userVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      await db.destroy();
    }
  });
});
