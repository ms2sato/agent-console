/**
 * Database connection tests against REAL database files.
 *
 * `initializeDatabase()` with no path creates `<AGENT_CONSOLE_HOME>/data.db` on
 * disk and runs the whole migration chain on it; every other database test
 * uses `:memory:` or memfs. This file pins what only a real file can show:
 * the file is created under the config directory, the file exists on disk,
 * and a freshly created file ends at `LATEST_SCHEMA_VERSION`.
 *
 * It lives in `packages/server`'s second `bun test` invocation (`package.json`
 * `test` script) because it needs the real filesystem: memfs is process-global
 * for the life of whichever `bun:test` process first loads `mock-fs-helper.ts`
 * (see `__tests__/utils/memfs-detection.ts`), and `bun:sqlite` opens real
 * files regardless of memfs. It must never import `mock-fs-helper.ts`; every
 * case runs `assertRealFs` first so a wiring mistake fails loudly instead of
 * silently exercising the simulation.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { sql } from 'kysely';
import {
  initializeDatabase,
  closeDatabase,
  getDatabase,
  LATEST_SCHEMA_VERSION,
} from '../connection.js';
import { getDbPath } from '../../lib/config.js';
import { JobQueue } from '../../jobs/job-queue.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import { readWithSqliteTool } from './helpers/second-process.js';

// Above the 5 s default: these run the whole migration chain on a real file, whose time follows the disk.
const MIGRATION_TIMEOUT_MS = 30_000;

/** Real-disk existence of the database file (Bun's native API bypasses fs mocks). */
const databaseFileExists = (): Promise<boolean> => Bun.file(getDbPath()).exists();

/** Create a unique temporary directory on the real filesystem. */
function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-test-'));
}

/** Remove a temporary directory created by `createTempDir`. */
function removeTempDir(dirPath: string): void {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

describe('database/connection', () => {
  let testDir: string;
  let originalEnv: string | undefined;

  beforeEach(async () => {
    await assertRealFs('connection-real-fs.test.ts');

    // Close any existing database connection from previous tests
    await closeDatabase();

    testDir = createTempDir();
    originalEnv = process.env.AGENT_CONSOLE_HOME;
    process.env.AGENT_CONSOLE_HOME = testDir;
  }, MIGRATION_TIMEOUT_MS);

  afterEach(async () => {
    await closeDatabase();
    process.env.AGENT_CONSOLE_HOME = originalEnv;
    removeTempDir(testDir);
  }, MIGRATION_TIMEOUT_MS);

  describe('initializeDatabase', () => {
    test('creates database file and runs migrations', async () => {
      expect(await databaseFileExists()).toBe(false);

      const db = await initializeDatabase();
      expect(db).toBeDefined();
      expect(await databaseFileExists()).toBe(true);

      // A freshly created file ends at the latest schema version.
      const result = await sql<{ user_version: number }>`PRAGMA user_version`.execute(db);
      expect(result.rows[0]?.user_version).toBe(LATEST_SCHEMA_VERSION);
    }, MIGRATION_TIMEOUT_MS);

    test('opens the database file in WAL', async () => {
      const db = await initializeDatabase();

      const result = await sql<{ journal_mode: string }>`PRAGMA journal_mode`.execute(db);
      expect(result.rows[0]?.journal_mode).toBe('wal');
    }, MIGRATION_TIMEOUT_MS);

    // Closing any descriptor of data.db in this process releases its locks, and
    // another process could then remove -wal while the server keeps writing to it.
    test('after start-up, another process that reads and closes cannot remove -wal', async () => {
      // A new data folder runs every migration, including those that take a backup.
      const db = await initializeDatabase();
      expect(fs.readdirSync(testDir).filter((name) => name.startsWith('data.db.bak.'))).toHaveLength(3);
      const jobQueue = new JobQueue(db, { concurrency: 1 });
      await jobQueue.start();
      await sql`CREATE TABLE probe (value INTEGER)`.execute(db);

      try {
        expect(readWithSqliteTool(getDbPath(), 'SELECT count(*) FROM probe')).toBe('0');
        expect(fs.existsSync(`${getDbPath()}-wal`)).toBe(true);
        await sql`INSERT INTO probe VALUES (1)`.execute(db);
        expect(readWithSqliteTool(getDbPath(), 'SELECT count(*) FROM probe')).toBe('1');
      } finally {
        await jobQueue.stop();
      }
    }, MIGRATION_TIMEOUT_MS);

    test('creates sessions and workers tables', async () => {
      const db = await initializeDatabase();

      // Verify sessions table exists with correct columns
      const sessionColumns = await sql<{ name: string }>`
        PRAGMA table_info(sessions)
      `.execute(db);
      const sessionColumnNames = sessionColumns.rows.map((r) => r.name);
      expect(sessionColumnNames).toContain('id');
      expect(sessionColumnNames).toContain('type');
      expect(sessionColumnNames).toContain('location_path');
      expect(sessionColumnNames).toContain('server_pid');
      expect(sessionColumnNames).toContain('created_at');
      expect(sessionColumnNames).toContain('initial_prompt');
      expect(sessionColumnNames).toContain('title');
      expect(sessionColumnNames).toContain('repository_id');
      expect(sessionColumnNames).toContain('worktree_id');

      // Verify workers table exists with correct columns
      const workerColumns = await sql<{ name: string }>`
        PRAGMA table_info(workers)
      `.execute(db);
      const workerColumnNames = workerColumns.rows.map((r) => r.name);
      expect(workerColumnNames).toContain('id');
      expect(workerColumnNames).toContain('session_id');
      expect(workerColumnNames).toContain('type');
      expect(workerColumnNames).toContain('name');
      expect(workerColumnNames).toContain('created_at');
      expect(workerColumnNames).toContain('pid');
      expect(workerColumnNames).toContain('agent_id');
      expect(workerColumnNames).toContain('base_commit');
    }, MIGRATION_TIMEOUT_MS);

    test('creates index on workers.session_id', async () => {
      const db = await initializeDatabase();

      const indexes = await sql<{ name: string }>`
        PRAGMA index_list(workers)
      `.execute(db);
      const indexNames = indexes.rows.map((r) => r.name);
      expect(indexNames).toContain('idx_workers_session_id');
    }, MIGRATION_TIMEOUT_MS);

    test('is idempotent (can be called multiple times)', async () => {
      const db1 = await initializeDatabase();
      const db2 = await initializeDatabase();

      expect(db1).toBe(db2);
    }, MIGRATION_TIMEOUT_MS);

    test('handles concurrent calls safely (mutex)', async () => {
      // Close any existing database first
      await closeDatabase();

      // Call initializeDatabase concurrently
      const [db1, db2, db3] = await Promise.all([
        initializeDatabase(),
        initializeDatabase(),
        initializeDatabase(),
      ]);

      // All should return the same instance
      expect(db1).toBe(db2);
      expect(db2).toBe(db3);

      // Verify database is functional
      const result = await sql<{ user_version: number }>`PRAGMA user_version`.execute(db1);
      expect(result.rows[0]?.user_version).toBeGreaterThanOrEqual(0);
    }, MIGRATION_TIMEOUT_MS);
  });

  describe('getDatabase', () => {
    test('throws error when not initialized', () => {
      expect(() => getDatabase()).toThrow(
        'Database not initialized. Call initializeDatabase() first.'
      );
    });

    test('returns database after initialization', async () => {
      await initializeDatabase();
      const db = getDatabase();
      expect(db).toBeDefined();
    }, MIGRATION_TIMEOUT_MS);
  });

  describe('closeDatabase', () => {
    test('closes the database connection', async () => {
      await initializeDatabase();
      await closeDatabase();

      // After closing, getDatabase should throw
      expect(() => getDatabase()).toThrow(
        'Database not initialized. Call initializeDatabase() first.'
      );
    }, MIGRATION_TIMEOUT_MS);

    test('is idempotent (can be called when not initialized)', async () => {
      // Should not throw
      await closeDatabase();
    });
  });

  describe('CRUD operations', () => {
    test('can insert and query sessions', async () => {
      const db = await initializeDatabase();

      // Insert a session
      await db
        .insertInto('sessions')
        .values({
          id: 'test-session-1',
          type: 'quick',
          location_path: '/tmp/test',
          server_pid: 12345,
          created_at: new Date().toISOString(),
          initial_prompt: 'test prompt',
          title: 'Test Session',
          repository_id: null,
          worktree_id: null,
        })
        .execute();

      // Query the session
      const session = await db
        .selectFrom('sessions')
        .selectAll()
        .where('id', '=', 'test-session-1')
        .executeTakeFirst();

      expect(session).toBeDefined();
      expect(session?.type).toBe('quick');
      expect(session?.location_path).toBe('/tmp/test');
      expect(session?.title).toBe('Test Session');
    }, MIGRATION_TIMEOUT_MS);

    test('can insert and query workers with foreign key', async () => {
      const db = await initializeDatabase();

      // Insert a session first
      const sessionId = 'test-session-2';
      await db
        .insertInto('sessions')
        .values({
          id: sessionId,
          type: 'worktree',
          location_path: '/tmp/test2',
          server_pid: 12345,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: 'repo-1',
          worktree_id: 'wt-1',
        })
        .execute();

      // Insert a worker
      await db
        .insertInto('workers')
        .values({
          id: 'worker-1',
          session_id: sessionId,
          type: 'agent',
          name: 'Claude',
          created_at: new Date().toISOString(),
          pid: 54321,
          agent_id: 'claude-code-builtin',
          base_commit: null,
        })
        .execute();

      // Query the worker
      const worker = await db
        .selectFrom('workers')
        .selectAll()
        .where('id', '=', 'worker-1')
        .executeTakeFirst();

      expect(worker).toBeDefined();
      expect(worker?.session_id).toBe(sessionId);
      expect(worker?.type).toBe('agent');
      expect(worker?.agent_id).toBe('claude-code-builtin');
    }, MIGRATION_TIMEOUT_MS);

    test('cascade deletes workers when session is deleted', async () => {
      const db = await initializeDatabase();

      // Insert a session
      const sessionId = 'test-session-3';
      await db
        .insertInto('sessions')
        .values({
          id: sessionId,
          type: 'quick',
          location_path: '/tmp/test3',
          server_pid: 12345,
          created_at: new Date().toISOString(),
          initial_prompt: null,
          title: null,
          repository_id: null,
          worktree_id: null,
        })
        .execute();

      // Insert a worker
      await db
        .insertInto('workers')
        .values({
          id: 'worker-2',
          session_id: sessionId,
          type: 'terminal',
          name: 'Terminal',
          created_at: new Date().toISOString(),
          pid: null,
          agent_id: null,
          base_commit: null,
        })
        .execute();

      // Delete the session
      await db.deleteFrom('sessions').where('id', '=', sessionId).execute();

      // Verify worker is also deleted
      const worker = await db
        .selectFrom('workers')
        .selectAll()
        .where('id', '=', 'worker-2')
        .executeTakeFirst();

      expect(worker).toBeUndefined();
    }, MIGRATION_TIMEOUT_MS);
  });
});
