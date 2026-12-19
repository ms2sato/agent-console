/**
 * Migration v59 tests -- `bootstrap_bindings`, the ties between a bootstrap-config key and the
 * resource the server created or adopted for it.
 */

import { describe, it, expect } from 'bun:test';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.js';
import { initializeDatabase, migrateToV59, LATEST_SCHEMA_VERSION } from '../connection.js';
import type { PragmaTableInfoRow } from './helpers/ddl-pin.js';

const TS = '2026-12-19T00:00:00.000Z';
const TABLE = 'bootstrap_bindings';

/** A database at the real v58 shape: the latest schema without the new table, at user_version 58. */
async function v58Db(): Promise<Kysely<Database>> {
  const db = await initializeDatabase(':memory:');
  await sql`DROP TABLE bootstrap_bindings`.execute(db);
  await sql`PRAGMA user_version = 58`.execute(db);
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

async function insertRaw(db: Kysely<Database>, kind: string, key: string, resourceId: string): Promise<void> {
  await sql`INSERT INTO bootstrap_bindings (kind, key, resource_id, created_at) VALUES (${kind}, ${key}, ${resourceId}, ${TS})`.execute(db);
}

describe('migration v59 (bootstrap_bindings)', () => {
  it('the v58 fixture really lacks the table', async () => {
    const db = await v58Db();
    try {
      expect(await tableExists(db)).toBe(false);
      expect(await userVersion(db)).toBe(58);
    } finally {
      await db.destroy();
    }
  });

  it('creates exactly the four columns of the approved DDL and stamps the version', async () => {
    const db = await v58Db();
    try {
      await migrateToV59(db);

      const cols = (await columns(db)).map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk]);
      expect(cols).toEqual([
        ['kind', 'TEXT', 1, null, 1],
        ['key', 'TEXT', 1, null, 2],
        ['resource_id', 'TEXT', 1, null, 0],
        ['created_at', 'TEXT', 1, null, 0],
      ]);
      expect(await userVersion(db)).toBe(59);
    } finally {
      await db.destroy();
    }
  });

  it('has the unique index on (kind, resource_id) and no foreign key', async () => {
    const db = await v58Db();
    try {
      await migrateToV59(db);

      const indexes = (await sql<{ name: string; unique: number }>`SELECT name, "unique" FROM pragma_index_list(${TABLE}) WHERE origin = 'c'`.execute(db)).rows;
      expect(indexes).toEqual([{ name: 'idx_bootstrap_bindings_resource', unique: 1 }]);
      const indexColumns = (await sql<{ name: string }>`SELECT name FROM pragma_index_info('idx_bootstrap_bindings_resource') ORDER BY seqno`.execute(db)).rows;
      expect(indexColumns.map((c) => c.name)).toEqual(['kind', 'resource_id']);
      expect((await sql`SELECT * FROM pragma_foreign_key_list(${TABLE})`.execute(db)).rows).toEqual([]);
    } finally {
      await db.destroy();
    }
  });

  it('accepts the three kinds, refuses any other kind, and refuses a repeated (kind, key) or (kind, resource_id)', async () => {
    const db = await v58Db();
    try {
      await migrateToV59(db);

      await insertRaw(db, 'repository', 'app', 'res-1');
      await insertRaw(db, 'session', 'app', 'res-1');
      await insertRaw(db, 'timer', 'app', 'res-1');
      await expect(insertRaw(db, 'endpoint', 'x', 'res-2')).rejects.toThrow();
      await expect(insertRaw(db, 'repository', 'app', 'res-2')).rejects.toThrow();
      await expect(insertRaw(db, 'repository', 'other', 'res-1')).rejects.toThrow();
    } finally {
      await db.destroy();
    }
  });

  it('a failure after the table is created rolls everything back to v58, and a rerun succeeds', async () => {
    const db = await v58Db();
    try {
      // A view that holds the index's name: CREATE TABLE runs first, then CREATE UNIQUE INDEX fails.
      await sql.raw('CREATE VIEW idx_bootstrap_bindings_resource AS SELECT id FROM repositories').execute(db);

      await expect(migrateToV59(db)).rejects.toThrow();

      expect(await tableExists(db)).toBe(false);
      expect(await userVersion(db)).toBe(58);

      await sql.raw('DROP VIEW idx_bootstrap_bindings_resource').execute(db);
      await migrateToV59(db);
      expect(await tableExists(db)).toBe(true);
      expect(await userVersion(db)).toBe(59);
    } finally {
      await db.destroy();
    }
  });

  it('a fresh database lands on the latest version with the table', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(59);
    const db = await initializeDatabase(':memory:');
    try {
      expect(await tableExists(db)).toBe(true);
      expect(await userVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      await db.destroy();
    }
  });
});
