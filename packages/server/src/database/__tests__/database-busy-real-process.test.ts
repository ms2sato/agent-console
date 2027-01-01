/**
 * The database while a second process holds a lock on the same file.
 *
 * Real file and real process: the lock is the operating system's. It runs in
 * `packages/server`'s second `bun test` invocation (`package.json`) and must
 * never import `mock-fs-helper.ts` or any other `mock.module` caller.
 *
 * `bun:sqlite` blocks this process while it waits, so the holder releases on
 * its own timer and announces the lock on stdout before the test goes on.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { sql, type Kysely } from 'kysely';
import { closeDatabase, createDatabaseForTest, initializeDatabase, LATEST_SCHEMA_VERSION } from '../connection.js';
import { DATABASE_BUSY_TIMEOUT_MS } from '../sqlite-lock-handling.js';
import type { Database } from '../schema.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const SHORT_HOLD_MS = 500;
/** Held until the test kills the holder. */
const LONG_HOLD_MS = 60_000;
const TEST_TIMEOUT_MS = 30_000;

type LockKind = 'read' | 'write' | 'exclusive';

const HOLDER_SCRIPT = `
  const { Database } = require('bun:sqlite');
  const db = new Database(process.env.HOLDER_DB);
  const kind = process.env.HOLDER_KIND;
  db.run('PRAGMA busy_timeout = 5000');
  db.run(kind === 'read' ? 'BEGIN' : kind === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN EXCLUSIVE');
  if (kind === 'read') db.query('SELECT count(*) FROM probe').get();
  console.log('locked');
  setTimeout(() => { db.run('COMMIT'); db.close(); }, Number(process.env.HOLDER_MS));
`;

describe('database while another process holds a lock', () => {
  let testDir: string;
  let dbPath: string;
  let originalHome: string | undefined;
  let db: Kysely<Database> | undefined;
  let holders: Bun.Subprocess[] = [];

  async function holdLock(kind: LockKind, holdMs: number): Promise<Bun.Subprocess> {
    const holder = Bun.spawn([process.execPath, '-e', HOLDER_SCRIPT], {
      env: { ...process.env, HOLDER_DB: dbPath, HOLDER_KIND: kind, HOLDER_MS: String(holdMs) },
      stdout: 'pipe',
      stderr: 'inherit',
    });
    holders.push(holder);
    const reader = holder.stdout.getReader();
    let output = '';
    while (!output.includes('locked')) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`lock holder ended before taking the lock: ${output}`);
      output += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return holder;
  }

  async function openWithProbeTable(): Promise<Kysely<Database>> {
    db = await createDatabaseForTest(dbPath);
    await sql`CREATE TABLE probe (value INTEGER)`.execute(db);
    return db;
  }

  async function probeValues(database: Kysely<Database>): Promise<number[]> {
    const result = await sql<{ value: number }>`SELECT value FROM probe`.execute(database);
    return result.rows.map((row) => row.value);
  }

  async function failureOf(run: () => Promise<unknown>): Promise<{ error: Error & { code?: string }; elapsedMs: number }> {
    const startedAt = performance.now();
    try {
      await run();
    } catch (err) {
      return { error: err as Error & { code?: string }, elapsedMs: performance.now() - startedAt };
    }
    throw new Error('expected the statement to fail');
  }

  function expectLockFailure({ error, elapsedMs }: Awaited<ReturnType<typeof failureOf>>): void {
    expect(error.code).toStartWith('SQLITE_BUSY');
    expect(error.message).toContain('database is locked');
    expect(error.message).toContain('another process holds the database');
    expect(error.message).toMatch(/waited \d+ ms/);
    expect(elapsedMs).toBeGreaterThanOrEqual(DATABASE_BUSY_TIMEOUT_MS * 0.9);
  }

  const readThenWrite = (database: Kysely<Database>, value: number) =>
    database.transaction().execute(async (trx) => {
      await sql`SELECT count(*) FROM probe`.execute(trx);
      await sql`INSERT INTO probe VALUES (${value})`.execute(trx);
    });

  beforeEach(async () => {
    await assertRealFs('database-busy-real-process.test.ts');
    await closeDatabase();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-busy-test-'));
    dbPath = path.join(testDir, 'data.db');
    originalHome = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = testDir;
  });

  afterEach(async () => {
    for (const holder of holders) {
      holder.kill();
      await holder.exited;
    }
    holders = [];
    await db?.destroy();
    db = undefined;
    await closeDatabase();
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  async function busyTimeoutOf(database: Kysely<Database>): Promise<number | undefined> {
    const result = await sql<{ timeout: number }>`PRAGMA busy_timeout`.execute(database);
    return result.rows[0]?.timeout;
  }

  test('both openers set the busy timeout', async () => {
    db = await createDatabaseForTest(dbPath);
    expect(await busyTimeoutOf(db)).toBe(2000);
    expect(await busyTimeoutOf(await initializeDatabase())).toBe(2000);
  }, TEST_TIMEOUT_MS);

  test('the first migration statement already waits for a lock', async () => {
    await holdLock('exclusive', SHORT_HOLD_MS);

    db = await createDatabaseForTest(dbPath);

    const result = await sql<{ user_version: number }>`PRAGMA user_version`.execute(db);
    expect(result.rows[0]?.user_version).toBe(LATEST_SCHEMA_VERSION);
  }, TEST_TIMEOUT_MS);

  /** Only outside WAL does a reader hold up a writer. */
  async function openInOldJournalMode(): Promise<Kysely<Database>> {
    const database = await openWithProbeTable();
    await sql`PRAGMA journal_mode = DELETE`.execute(database);
    return database;
  }

  test("a write during a read lock shorter than the wait succeeds", async () => {
    const database = await openInOldJournalMode();
    await holdLock('read', SHORT_HOLD_MS);

    await sql`INSERT INTO probe VALUES (1)`.execute(database);

    expect(await probeValues(database)).toEqual([1]);
  }, TEST_TIMEOUT_MS);

  test('a write during a longer read lock fails after about the wait and says why', async () => {
    const database = await openInOldJournalMode();
    await holdLock('read', LONG_HOLD_MS);

    expectLockFailure(await failureOf(() => sql`INSERT INTO probe VALUES (1)`.execute(database)));
  }, TEST_TIMEOUT_MS);

  test("a read-then-write transaction waits for a short write lock", async () => {
    const database = await openWithProbeTable();
    await holdLock('write', SHORT_HOLD_MS);

    await readThenWrite(database, 1);

    expect(await probeValues(database)).toEqual([1]);
  }, TEST_TIMEOUT_MS);

  test('a timed-out BEGIN fails after about the wait and the connection takes the next write', async () => {
    const database = await openWithProbeTable();
    const holder = await holdLock('write', LONG_HOLD_MS);

    expectLockFailure(await failureOf(() => readThenWrite(database, 1)));

    holder.kill();
    await holder.exited;
    await readThenWrite(database, 2);
    expect(await probeValues(database)).toEqual([2]);
  }, TEST_TIMEOUT_MS);
});
