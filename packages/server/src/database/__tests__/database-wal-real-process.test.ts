/**
 * The database in WAL mode, on real files and with real second processes: the
 * switch, what it changes and does not, and the backup taken before a migration.
 *
 * It runs in `packages/server`'s second `bun test` invocation (`package.json`)
 * and must never import `mock-fs-helper.ts` or any other `mock.module` caller.
 * Every database here is opened by explicit path inside a temporary folder.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn, setDefaultTimeout } from 'bun:test';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { sql, Kysely } from 'kysely';
import { Database as BunDatabase } from 'bun:sqlite';
import { backupDatabaseFile, createDatabaseForTest, migrateToV19, migrateToV43 } from '../connection.js';
import { switchToWal, type JournalModeLog } from '../journal-mode.js';
import { DATABASE_BUSY_TIMEOUT_MS, LockAwareSqliteDialect } from '../sqlite-lock-handling.js';
import { describeStartupFailure } from '../../lib/startup-failure.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type { Database } from '../schema.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import {
  readWithSqliteTool,
  spawnLockHolder,
  spawnStatement,
  spawnWalWriter,
  waitForOutput,
  writeAndStopCleanly,
  type LockKind,
} from './helpers/second-process.js';

/** Held until the test kills the holder. */
const LONG_HOLD_MS = 60_000;
/** Has to stay well above the busy timeout, or a write would pass by waiting. */
const LONG_READ_MS = 5_000;
const AT_ONCE_MS = 1_000;
const RELEASE_WITHIN_BOUND_MS = 700;
/** The switch is bounded by 2000 ms; the rest is room for a loaded host. */
const SWITCH_LIMIT_MS = 2_500;
/** For every test here: each one commits to the real disk, which is slow on a loaded host. */
const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const REAL_CHMOD = fsPromises.chmod;
const REAL_RENAME = fsPromises.rename;

interface LogLine {
  level: 'info' | 'warn';
  fields: Record<string, string>;
  message: string;
}

describe('database in WAL mode', () => {
  let testDir: string;
  let dbPath: string;
  let db: Kysely<Database> | undefined;
  let opened: BunDatabase[] = [];
  let children: Bun.Subprocess[] = [];
  let extraDirs: string[] = [];

  beforeEach(async () => {
    await assertRealFs('database-wal-real-process.test.ts');
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-wal-test-'));
    dbPath = path.join(testDir, 'data.db');
  });

  afterEach(async () => {
    await killChildren();
    await db?.destroy();
    db = undefined;
    for (const database of opened) database.close();
    opened = [];
    fs.chmodSync(testDir, 0o700);
    for (const dir of [testDir, ...extraDirs]) fs.rmSync(dir, { recursive: true, force: true });
    extraDirs = [];
  });

  async function killChildren(): Promise<void> {
    for (const child of children) {
      child.kill();
      await child.exited;
    }
    children = [];
  }

  /** A connection as the opener has it before it asks for WAL. */
  function openRaw(): BunDatabase {
    const database = new BunDatabase(dbPath);
    database.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
    opened.push(database);
    return database;
  }

  function read(database: BunDatabase, statement: string): unknown {
    const prepared = database.prepare<Record<string, unknown>, []>(statement);
    try {
      return Object.values(prepared.get() ?? {})[0];
    } finally {
      prepared.finalize();
    }
  }

  async function pragmaOf(database: Kysely<Database>, name: 'journal_mode' | 'synchronous'): Promise<unknown> {
    const result = await sql<Record<string, unknown>>`PRAGMA ${sql.raw(name)}`.execute(database);
    return result.rows[0]?.[name];
  }

  async function holdLock(kind: LockKind, holdMs: number): Promise<Bun.Subprocess> {
    const holder = spawnLockHolder(dbPath, kind, holdMs);
    children.push(holder);
    await waitForOutput(holder, 'locked');
    return holder;
  }

  describe('switching', () => {
    let lines: LogLine[];
    const log: JournalModeLog = {
      info: (fields, message) => lines.push({ level: 'info', fields, message }),
      warn: (fields, message) => lines.push({ level: 'warn', fields, message }),
    };

    beforeEach(() => {
      lines = [];
    });

    function deleteModeDatabase(): BunDatabase {
      const database = openRaw();
      database.run('CREATE TABLE probe (value INTEGER)');
      return database;
    }

    function timed(run: () => void): number {
      const startedAt = performance.now();
      run();
      return performance.now() - startedAt;
    }

    const switched = { level: 'info' as const, fields: { event: 'database_journal_mode', mode: 'wal' } };
    const notSwitched = (mode: string, reason?: string) => ({
      level: 'warn' as const,
      fields: { event: 'database_journal_mode', requested: 'wal', mode, ...(reason && { reason }) },
    });

    function expectOneLine(expected: Omit<LogLine, 'message'>): void {
      expect(lines).toEqual([{ ...expected, message: expect.any(String) }]);
      expect(JSON.stringify(lines)).not.toContain(testDir);
    }

    test('a file database is switched and says so in one info line', () => {
      const database = deleteModeDatabase();

      switchToWal(database, { log });

      expect(read(database, 'PRAGMA journal_mode')).toBe('wal');
      expect(read(database, 'PRAGMA busy_timeout')).toBe(DATABASE_BUSY_TIMEOUT_MS);
      expectOneLine(switched);
    });

    test('a writer that releases within the bound is waited for', async () => {
      const database = deleteModeDatabase();
      await holdLock('write', RELEASE_WITHIN_BOUND_MS);

      switchToWal(database, { log });

      expect(read(database, 'PRAGMA journal_mode')).toBe('wal');
      expectOneLine(switched);
    });

    for (const kind of ['write', 'read'] as const) {
      test(`a ${kind} lock held past the bound leaves the old mode after about the bound`, async () => {
        const database = deleteModeDatabase();
        await holdLock(kind, LONG_HOLD_MS);

        const elapsedMs = timed(() => switchToWal(database, { log }));

        expect(elapsedMs).toBeGreaterThanOrEqual(1_800);
        expect(elapsedMs).toBeLessThan(SWITCH_LIMIT_MS);
        expect(read(database, 'PRAGMA busy_timeout')).toBe(DATABASE_BUSY_TIMEOUT_MS);
        expectOneLine(notSwitched('delete'));
        expect(lines[0]?.message).toContain('until the next start');
      });
    }

    test('a wait inside SQLite after earlier retries counts toward the same bound', async () => {
      // The write lock is refused at once and retried; once it is gone, the
      // pragma waits by itself for the reader, with only the time left over.
      const database = deleteModeDatabase();
      await holdLock('read', LONG_HOLD_MS);
      await holdLock('write', 1_500);

      const elapsedMs = timed(() => switchToWal(database, { log }));

      expect(elapsedMs).toBeLessThan(SWITCH_LIMIT_MS);
      expectOneLine(notSwitched('delete'));
    });

    test('SQLite older than 3.51.3 is not switched; 3.51.3 is', () => {
      const database = deleteModeDatabase();

      for (const sqliteVersion of ['3.51.2', '3.9.0']) {
        lines = [];
        switchToWal(database, { log, sqliteVersion });
        expect(read(database, 'PRAGMA journal_mode')).toBe('delete');
        expectOneLine(notSwitched('delete', 'sqlite_version'));
      }

      lines = [];
      switchToWal(database, { log, sqliteVersion: '3.51.3' });
      expectOneLine(switched);
    });

    test('a file already in WAL stays open in WAL on an old SQLite, with the warn line', () => {
      const database = deleteModeDatabase();
      database.run('PRAGMA journal_mode = WAL');

      switchToWal(database, { log, sqliteVersion: '3.51.2' });

      expect(read(database, 'PRAGMA journal_mode')).toBe('wal');
      expectOneLine(notSwitched('wal', 'sqlite_version'));
      expect(lines[0]?.message).toBe(
        'The database file is in WAL mode and this SQLite is older than the supported version',
      );
    });

    test('a file that cannot be written is thrown, not taken for a lock', () => {
      deleteModeDatabase();
      fs.chmodSync(dbPath, 0o400);
      // Presence control: a privileged user would write here anyway.
      expect(() => fs.appendFileSync(dbPath, '')).toThrow();

      expect(() => switchToWal(openRaw(), { log })).toThrow('readonly');
      expect(lines).toEqual([]);
    });

    test('an error other than a lock is thrown', () => {
      fs.writeFileSync(dbPath, 'this is not a database'.repeat(100));

      expect(() => switchToWal(openRaw(), { log })).toThrow('file is not a database');
      expect(lines).toEqual([]);
    });
  });

  describe('opening', () => {
    test('a new file database is in WAL, also for a second connection, with synchronous still 2', async () => {
      db = await createDatabaseForTest(dbPath);

      expect(await pragmaOf(db, 'journal_mode')).toBe('wal');
      expect(read(openRaw(), 'PRAGMA journal_mode')).toBe('wal');
      expect(await pragmaOf(db, 'synchronous')).toBe(2);
    });

    test('an in-memory database is not in WAL', async () => {
      db = await createDatabaseForTest();

      expect(await pragmaOf(db, 'journal_mode')).toBe('memory');
    });

    test('a database another process is writing to still opens, in the old mode', async () => {
      const first = await createDatabaseForTest(dbPath);
      await sql`PRAGMA journal_mode = DELETE`.execute(first);
      await sql`CREATE TABLE probe (value INTEGER)`.execute(first);
      await first.destroy();
      await holdLock('write', LONG_HOLD_MS);

      db = await createDatabaseForTest(dbPath);

      expect(await pragmaOf(db, 'journal_mode')).toBe('delete');
    });

    test('a leftover -wal after a hard kill opens with every committed row', async () => {
      // This process must hold no connection yet: a deferred close of one could
      // remove -wal once the writer is gone.
      const writer = spawnWalWriter(dbPath, 50);
      children.push(writer);
      await waitForOutput(writer, 'written');
      writer.kill('SIGKILL');
      await writer.exited;
      // Presence control: the rows have to be in the leftover file.
      expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

      db = await createDatabaseForTest(dbPath);

      const result = await sql<{ count: number }>`SELECT count(*) AS count FROM probe`.execute(db);
      expect(result.rows[0]?.count).toBe(50);
    });

    test('after a clean stop the database file alone holds every row', async () => {
      await writeAndStopCleanly(dbPath);

      expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
      expect(probeValuesInLoneCopy(dbPath)).toEqual([1, 2]);
    });

    test('a read-only directory ends in a working open or a failure that has a start-up text', async () => {
      await (await createDatabaseForTest(dbPath)).destroy();
      fs.chmodSync(testDir, 0o500);
      // Presence control: a privileged user would write here anyway.
      expect(() => fs.writeFileSync(path.join(testDir, 'probe-file'), '')).toThrow();

      let failure: unknown;
      try {
        db = await createDatabaseForTest(dbPath);
      } catch (err) {
        failure = err;
      }

      if (failure === undefined) {
        expect(await pragmaOf(db!, 'journal_mode')).toBe('wal');
      } else {
        expect(describeStartupFailure(failure, dbPath).join('\n')).toContain('The server cannot write to the database');
      }
    });

    test("a crash backup restored by the guide's steps has the rows that were only in -wal", async () => {
      const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-wal-backup-'));
      const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-wal-live-'));
      extraDirs.push(backupDir, liveDir);
      const livePath = path.join(liveDir, 'data.db');
      /** Leaves a database as a crashed server does. */
      const crashedDatabase = async (file: string, rows: number) => {
        const writer = spawnWalWriter(file, rows);
        children.push(writer);
        await waitForOutput(writer, 'written');
        writer.kill('SIGKILL');
        await writer.exited;
      };
      await crashedDatabase(dbPath, 50);
      fs.copyFileSync(dbPath, path.join(backupDir, 'data.db'));
      fs.copyFileSync(`${dbPath}-wal`, path.join(backupDir, 'data.db-wal'));
      await crashedDatabase(livePath, 10);
      // Presence controls: an old -wal is in the way, and the backup's data.db alone has no table.
      expect(fs.statSync(`${livePath}-wal`).size).toBeGreaterThan(0);
      const alone = path.join(testDir, 'alone.db');
      fs.copyFileSync(path.join(backupDir, 'data.db'), alone);
      const lone = new BunDatabase(alone);
      opened.push(lone);
      expect(read(lone, "SELECT count(*) FROM sqlite_master WHERE name = 'probe'")).toBe(0);

      for (const suffix of ['-wal', '-shm', '-journal']) {
        if (fs.existsSync(`${livePath}${suffix}`)) {
          fs.renameSync(`${livePath}${suffix}`, path.join(backupDir, `moved-away${suffix}`));
        }
      }
      fs.copyFileSync(path.join(backupDir, 'data.db'), livePath);
      fs.copyFileSync(path.join(backupDir, 'data.db-wal'), `${livePath}-wal`);
      db = await createDatabaseForTest(livePath);

      const result = await sql<{ count: number }>`SELECT count(*) AS count FROM probe`.execute(db);
      expect(result.rows[0]?.count).toBe(50);
    });
  });

  describe('beside another process', () => {
    beforeEach(async () => {
      db = await createDatabaseForTest(dbPath);
      await sql`CREATE TABLE probe (value INTEGER)`.execute(db);
    });

    test('a write during a long read succeeds at once', async () => {
      const holder = await holdLock('read', LONG_READ_MS);

      const startedAt = performance.now();
      await sql`INSERT INTO probe VALUES (1)`.execute(db!);

      expect(performance.now() - startedAt).toBeLessThan(AT_ONCE_MS);
      // The read was still held when the write returned.
      expect(holder.exitCode).toBeNull();
    });

    test('a write during a write lock longer than the wait still fails after about the wait', async () => {
      await holdLock('write', LONG_HOLD_MS);

      const startedAt = performance.now();
      const write = sql`INSERT INTO probe VALUES (1)`.execute(db!);

      await expect(write).rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(DATABASE_BUSY_TIMEOUT_MS * 0.9);
    });
  });

  /** Rows of `probe` in a copy of `file` taken alone into an empty folder, without side files. */
  function probeValuesInLoneCopy(file: string): number[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-console-db-wal-copy-'));
    extraDirs.push(dir);
    const copy = path.join(dir, 'data.db');
    fs.copyFileSync(file, copy);
    const database = new BunDatabase(copy);
    try {
      expect(read(database, 'PRAGMA integrity_check')).toBe('ok');
      const select = database.prepare<{ value: number }, []>('SELECT value FROM probe ORDER BY value');
      try {
        return select.all().map((row) => row.value);
      } finally {
        select.finalize();
      }
    } finally {
      database.close();
    }
  }

  describe('the backup before a migration', () => {
    /** A WAL database whose schema is in the main file and whose later rows are only in -wal. */
    function walDatabase(schema: string, rows: string): Kysely<Database> {
      const bunDb = openRaw();
      bunDb.run('PRAGMA journal_mode = WAL');
      bunDb.run('PRAGMA wal_autocheckpoint = 0');
      bunDb.exec(schema);
      bunDb.run('PRAGMA wal_checkpoint(TRUNCATE)');
      bunDb.exec(rows);
      return new Kysely<Database>({ dialect: new LockAwareSqliteDialect(bunDb) });
    }

    const probeDatabase = () =>
      walDatabase('CREATE TABLE probe (value INTEGER)', 'INSERT INTO probe VALUES (1), (2), (3)');

    /** The smallest v18 shape `migrateToV19` works on. */
    const v18Database = () =>
      walDatabase(
        `CREATE TABLE probe (value INTEGER);
         CREATE TABLE users (id TEXT PRIMARY KEY);
         CREATE TABLE sessions (
           id TEXT PRIMARY KEY, type TEXT NOT NULL, location_path TEXT NOT NULL, server_pid INTEGER,
           created_at TEXT NOT NULL DEFAULT (datetime('now')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now')),
           initial_prompt TEXT, title TEXT, repository_id TEXT, worktree_id TEXT, paused_at TEXT,
           parent_session_id TEXT, parent_worker_id TEXT, created_by TEXT, data_scope TEXT,
           data_scope_slug TEXT, recovery_state TEXT NOT NULL DEFAULT 'healthy',
           orphaned_at INTEGER, orphaned_reason TEXT
         );
         PRAGMA user_version = 18;`,
        'INSERT INTO probe VALUES (1), (2), (3)',
      );

    /** Backups and unfinished backups alike. */
    const backupFiles = () => fs.readdirSync(testDir).filter((name) => name.startsWith('data.db.bak.'));

    const backupOf = async (database: Kysely<Database>) => (await backupDatabaseFile(database, dbPath, 1, 2))!;

    /** Runs `hook` once the temporary file exists, right before SQLite fills it. */
    async function beforeVacuum<T>(hook: () => void | Promise<void>, run: () => Promise<T>): Promise<T> {
      expect(fsPromises.chmod).toBe(REAL_CHMOD);
      const spy = spyOn(fsPromises, 'chmod').mockImplementation(async (file, mode) => {
        await hook();
        await REAL_CHMOD(file, mode);
      });
      try {
        return await run();
      } finally {
        spy.mockRestore();
        expect(fsPromises.chmod).toBe(REAL_CHMOD);
      }
    }

    test('has the rows that were only in -wal, through a migration', async () => {
      db = v18Database();
      // Presence control: without -wal the rows are not there.
      expect(probeValuesInLoneCopy(dbPath)).toEqual([]);

      await migrateToV19(db, dbPath);

      expect(backupFiles()).toHaveLength(1);
      expect(backupFiles()[0]).toMatch(/^data\.db\.bak\.v18-to-v19\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
      expect(probeValuesInLoneCopy(path.join(testDir, backupFiles()[0]!))).toEqual([1, 2, 3]);
    });

    test('is taken before the v43 data check can reject', async () => {
      db = walDatabase(
        'CREATE TABLE sessions (id TEXT, created_at TEXT, updated_at TEXT); PRAGMA user_version = 42;',
        "INSERT INTO sessions VALUES ('s', 'not a time', 'not a time')",
      );

      await expect(migrateToV43(db, dbPath)).rejects.toThrow(/1 sessions row\(s\)/);

      expect(backupFiles()).toEqual([expect.stringMatching(/^data\.db\.bak\.v42-to-v43\./)]);
    });

    test('works for a database that is not in WAL', async () => {
      db = probeDatabase();
      await sql`PRAGMA journal_mode = DELETE`.execute(db);

      expect(probeValuesInLoneCopy(await backupOf(db))).toEqual([1, 2, 3]);
    });

    test('leaves the lock on the database file, so another tool cannot remove -wal', async () => {
      db = probeDatabase();

      await backupOf(db);

      expect(readWithSqliteTool(dbPath, 'SELECT count(*) FROM probe')).toBe('3');
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
      await sql`INSERT INTO probe VALUES (4)`.execute(db);
      expect(readWithSqliteTool(dbPath, 'SELECT count(*) FROM probe')).toBe('4');
    });

    for (const permissions of [0o600, 0o660]) {
      test(`has the permissions ${permissions.toString(8)} of the database file`, async () => {
        db = probeDatabase();
        fs.chmodSync(dbPath, permissions);

        const backup = await backupOf(db);

        expect(fs.statSync(backup).mode & 0o777).toBe(permissions);
        expect(probeValuesInLoneCopy(backup)).toEqual([1, 2, 3]);
      });
    }

    test('holds all or nothing of a large transaction committed while it is taken', async () => {
      const pad = 'x'.repeat(900);
      db = walDatabase(
        'CREATE TABLE probe (value INTEGER, pad TEXT)',
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000)
         INSERT INTO probe SELECT 0, '${pad}' FROM n`,
      );
      let writer: ReturnType<typeof spawnStatement> | undefined;

      const backup = await beforeVacuum(async () => {
        writer = spawnStatement(dbPath, 'UPDATE probe SET value = 1');
        children.push(writer);
        await waitForOutput(writer, 'writing');
      }, () => backupOf(db!));

      expect(await writer!.exited).toBe(0);
      // Reach: a plain file copy fails here only because the rows are still in
      // -wal, not because a half-written backup gets produced.
      const values = probeValuesInLoneCopy(backup);
      expect(values).toHaveLength(6000);
      expect(new Set(values).size).toBe(1);
    });

    async function expectVersion18(database: Kysely<Database>): Promise<void> {
      const version = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
      expect(version.rows[0]?.user_version).toBe(18);
    }

    for (const step of ['chmod', 'rename'] as const) {
      test(`a failing ${step} leaves no file and stops the migration`, async () => {
        db = v18Database();
        let filesAtFailure: string[] = [];
        const real = step === 'chmod' ? REAL_CHMOD : REAL_RENAME;
        expect(fsPromises[step]).toBe(real);
        const spy = spyOn(fsPromises, step).mockImplementation(async () => {
          filesAtFailure = backupFiles();
          throw new Error(`${step} refused`);
        });

        try {
          await expect(migrateToV19(db, dbPath)).rejects.toThrow(`${step} refused`);
        } finally {
          spy.mockRestore();
          expect(fsPromises[step]).toBe(real);
        }

        // Presence control: the temporary file was there to be removed.
        expect(filesAtFailure).toHaveLength(1);
        expect(backupFiles()).toEqual([]);
        await expectVersion18(db);
      });
    }

    test('a lock that outlasts the wait leaves no file, stops the migration and prints the lock text', async () => {
      db = v18Database();
      // Only outside WAL can another connection keep this one from reading.
      await sql`PRAGMA journal_mode = DELETE`.execute(db);

      const failure = await beforeVacuum(
        async () => {
          await holdLock('exclusive', LONG_HOLD_MS);
        },
        () =>
          migrateToV19(db!, dbPath).then(
            () => undefined,
            (err: unknown) => err,
          ),
      );
      await killChildren();

      const text = describeStartupFailure(failure, dbPath).join('\n');
      const waitedMs = Number(/Another process holds the database \(waited (\d+) ms\)/.exec(text)?.[1]);
      expect(waitedMs).toBeGreaterThanOrEqual(DATABASE_BUSY_TIMEOUT_MS * 0.9);
      expect(backupFiles()).toEqual([]);
      await expectVersion18(db);
    });

    test('keeps the reading order of deferred notifications', async () => {
      db = await createDatabaseForTest(dbPath);
      // The parents are not the subject, so foreign keys are off on this connection.
      const raw = openRaw();
      raw.run('PRAGMA foreign_keys = OFF');
      // Every row has the same time, so only the arrival order can decide.
      const insert = (id: string) =>
        raw.run(
          `INSERT INTO deferred_worker_notifications (id, session_id, worker_id, kind, params_json, created_at)
           VALUES (?, 's', 'w', 'k', '{}', '2027-01-01T00:00:00.000Z')`,
          [id],
        );
      // Ids run against arrival order, and gaps are left between the rows.
      for (let i = 0; i < 200; i++) insert(`id-${999 - i}`);
      raw.run('DELETE FROM deferred_worker_notifications WHERE rowid <= 5 OR rowid % 3 = 0');
      for (let i = 0; i < 20; i++) insert(`late-${19 - i}`);

      const backup = await backupOf(db);

      const order = async (database: Kysely<Database>) =>
        (await new SqliteDeferredWorkerNotificationRepository(database).listBySession('s')).map((row) => row.id);
      const original = await order(db);
      const copy = await createDatabaseForTest(backup);
      try {
        expect(await order(copy)).toEqual(original);
      } finally {
        await copy.destroy();
      }
      // Presence control: the order is not the one of the ids.
      expect(original).not.toEqual([...original].sort());
    });
  });
});
