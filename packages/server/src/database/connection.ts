import { Kysely, sql } from 'kysely';
import { Database as BunDatabase } from 'bun:sqlite';
import * as path from 'path';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as v from 'valibot';
import type { AgentDefinition } from '@agent-console/shared';
import { AgentDefinitionSchema, DEFAULT_FORK_POINT_SPEC } from '@agent-console/shared';
import type { Database } from './schema.js';
import type { PersistedSession, PersistedRepository } from '../repositories/persisted-types.js';
import { getConfigDir, getDbPath, getRepositoryDir } from '../lib/config.js';
import { getRemoteUrl, parseOrgRepo } from '../lib/git.js';
import { createLogger } from '../lib/logger.js';
import { isValidSlug } from '../lib/session-data-path.js';
import { toSessionRow, toWorkerRow, toRepositoryRow, toAgentRow } from './mappers.js';
import { addDatetime, NOW_ISO8601, ISO8601_GLOB_PATTERN } from './schema-helpers.js';
import { DATABASE_BUSY_TIMEOUT_MS, LockAwareSqliteDialect } from './sqlite-lock-handling.js';
import { switchToWal } from './journal-mode.js';

const logger = createLogger('database');

/**
 * Check if an error is a SQLite "duplicate column name" error.
 * Used by migrations to make ALTER TABLE ADD COLUMN idempotent.
 */
function isDuplicateColumnError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('duplicate column name');
}

/**
 * Sentinel value used by callers (and tests) to opt out of pre-migration
 * backup. Matches the path that Bun SQLite uses for in-memory databases.
 */
const IN_MEMORY_DB_PATH = ':memory:';

/**
 * Let SQLite write the whole database, as one consistent state, into `backupPath`.
 *
 * It is written under a temporary name and renamed when complete. The temporary
 * file is created before SQLite fills it, because SQLite would create it with
 * wider permissions than the database file may have.
 */
async function vacuumInto(database: Kysely<Database>, dbPath: string, backupPath: string): Promise<void> {
  const permissions = (await fsPromises.stat(dbPath)).mode & 0o777;
  const temporaryPath = `${backupPath}.tmp`;
  const handle = await fsPromises.open(temporaryPath, 'wx', 0o600);
  try {
    await handle.close();
    await fsPromises.chmod(temporaryPath, permissions);
    await sql`VACUUM INTO ${temporaryPath}`.execute(database);
    await fsPromises.rename(temporaryPath, backupPath);
  } catch (error) {
    await fsPromises.unlink(temporaryPath).catch((unlinkError: unknown) => {
      logger.warn({ err: unlinkError, temporaryPath }, 'Failed to remove the unfinished database backup');
    });
    throw error;
  }
}

/**
 * Create a sibling backup copy of the SQLite database before running a
 * disruptive migration (e.g. table-recreation in v19).
 *
 * The backup file lives next to the database with a deterministic suffix that
 * encodes the version transition and a timestamp, e.g.:
 *   /path/to/agentconsole.db.bak.v18-to-v19.2026-04-25T20-39-00-000Z
 *
 * Behaviour:
 *   - In-memory databases (`:memory:`) are skipped — there is no file to copy.
 *     Returns `null` so callers can distinguish "skipped" from "succeeded".
 *   - The backup has the database file's permissions.
 *   - On failure, no file is left and the underlying error is re-thrown so the
 *     caller can abort the migration without bumping the schema version.
 *   - Must be called outside a transaction on `database`.
 *   - Colons and dots in the ISO-8601 timestamp are replaced with `-` so the
 *     filename is portable across filesystems.
 *
 * @returns The absolute path to the backup file, or `null` when skipped.
 */
export async function backupDatabaseFile(
  database: Kysely<Database>,
  dbPath: string,
  fromVersion: number,
  toVersion: number
): Promise<string | null> {
  if (dbPath === IN_MEMORY_DB_PATH) {
    return null;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${dbPath}.bak.v${fromVersion}-to-v${toVersion}.${timestamp}`;

  await vacuumInto(database, dbPath, backupPath);

  return backupPath;
}

/**
 * The one way a database file is opened. The server process must not open `data.db` other than
 * through SQLite, because closing any descriptor of the file releases the process's locks on it.
 */
function openDatabase(dbPath: string): Kysely<Database> {
  const bunDb = new BunDatabase(dbPath);
  // Before any other statement, so that the first one already waits for a lock.
  bunDb.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
  if (dbPath !== IN_MEMORY_DB_PATH) switchToWal(bunDb);
  return new Kysely<Database>({ dialect: new LockAwareSqliteDialect(bunDb) });
}

let db: Kysely<Database> | null = null;

/**
 * Promise-based mutex to ensure database is initialized only once.
 * Protects against race conditions when multiple calls happen concurrently.
 */
let initializationPromise: Promise<Kysely<Database>> | null = null;

/**
 * Get the database instance.
 * @throws Error if database is not initialized
 */
export function getDatabase(): Kysely<Database> {
  if (!db) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return db;
}

/**
 * Initialize the SQLite database.
 * Creates the database file if it doesn't exist and runs migrations.
 * Uses a Promise-based mutex to prevent race conditions from concurrent calls.
 * @param dbPath - Optional database path. Use ':memory:' for in-memory database (useful for tests).
 *                 If not specified, uses the default path in config directory.
 * @returns The initialized Kysely database instance
 */
export async function initializeDatabase(dbPath?: string): Promise<Kysely<Database>> {
  // Fast path: return existing instance (only for default path)
  if (db && !dbPath) return db;

  // If initialization is already in progress, wait for it (only for default path)
  if (initializationPromise && !dbPath) {
    return initializationPromise;
  }

  // Start initialization and store the promise for concurrent callers
  const promise = doInitializeDatabase(dbPath);

  // Only cache the promise for default path (production use)
  if (!dbPath) {
    initializationPromise = promise;
  }

  try {
    return await promise;
  } finally {
    // Clear the promise after completion (success or failure)
    // This allows retry on next call if initialization failed
    if (!dbPath) {
      initializationPromise = null;
    }
  }
}

/**
 * Internal function that performs the actual database initialization.
 * Should only be called from initializeDatabase() with proper mutex protection.
 * @param customDbPath - Optional custom database path. Use ':memory:' for in-memory database.
 */
async function doInitializeDatabase(customDbPath?: string): Promise<Kysely<Database>> {
  const isInMemory = customDbPath === ':memory:';
  const dbPath = customDbPath ?? getDbPath();

  // Ensure config directory exists (skip for in-memory database)
  if (!isInMemory) {
    const configDir = path.dirname(dbPath);
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }
  }

  logger.info({ dbPath }, 'Initializing SQLite database');

  const database = openDatabase(dbPath);

  // Enable foreign key constraints (required for cascade deletes)
  await sql`PRAGMA foreign_keys = ON`.execute(database);

  // Run schema migrations
  await runMigrations(database, dbPath);

  // Migrate data from JSON (one-time, skip for in-memory database)
  if (!isInMemory) {
    await migrateFromJson(database);
  }

  // Set global db for default path OR in-memory database
  // In-memory is used for testing: test setup initializes once, and subsequent calls return it
  if (!customDbPath || isInMemory) {
    db = database;
  }

  return database;
}

/**
 * Close the database connection.
 * Should be called during server shutdown.
 */
export async function closeDatabase(): Promise<void> {
  if (db) {
    await db.destroy();
    db = null;
    logger.info('Database connection closed');
  }
}

/**
 * Get the global database instance (for comparison purposes).
 * @internal Used by AppContext to avoid double-destroy.
 */
export function getGlobalDatabase(): Kysely<Database> | null {
  return db;
}

/**
 * Create a standalone database for testing.
 * Defaults to an in-memory SQLite database with all migrations applied.
 * Does NOT modify the global `db` variable, ensuring test isolation.
 *
 * @param dbPath - Filesystem path for the database, or `:memory:` (default).
 *   A file path lets a second `createDatabaseForTest` call against the same
 *   path load rows a first call persisted -- used by tests / smokes that
 *   need to verify data survives a fresh boot (e.g. a real startup path
 *   loading a definition through its repository), which an in-memory
 *   database cannot do since each call gets its own isolated instance.
 *   The migration pre-flight backup (see `runMigrations` below) is always
 *   skipped for this factory, regardless of `dbPath` -- it never touches
 *   `fs/promises`.
 * @returns A new Kysely database instance for testing
 */
export async function createDatabaseForTest(dbPath: string = IN_MEMORY_DB_PATH): Promise<Kysely<Database>> {
  logger.debug({ dbPath }, 'Creating database for test');

  const database = openDatabase(dbPath);

  // Enable foreign key constraints
  await sql`PRAGMA foreign_keys = ON`.execute(database);

  // Run schema migrations. Deliberately pass the `:memory:` sentinel here
  // even when the database itself is file-backed (a real `dbPath`): a test
  // database is never a pre-existing production file, so the v19 migration
  // pre-flight backup (`backupDatabaseFile`) has nothing worth protecting.
  // Passing `IN_MEMORY_DB_PATH` skips that backup's `fsPromises.copyFile`
  // call entirely, which is also what keeps this factory correct when run
  // inside the full server test suite: `bun:sqlite` writes
  // the real file to real disk regardless of `dbPath`, but `fs/promises`
  // itself is process-globally mocked to memfs the moment any sibling test
  // file in the same process imports `test-utils.js` (see
  // `.claude/rules/testing.md` Anti-Pattern #2) -- so `copyFile(dbPath, ...)`
  // would look for the real file on the virtual filesystem and fail with
  // ENOENT, even though the real file exists on real disk. Passing
  // `dbPath` here would only be correct in isolation, never in the full
  // suite. This skip is local to THIS factory only --
  // the production path (`initializeDatabase` / `doInitializeDatabase`
  // above) is untouched and still passes its real `dbPath` into
  // `runMigrations`, so the v19 backup still runs for real installs.
  await runMigrations(database, IN_MEMORY_DB_PATH);

  return database;
}

/**
 * The schema version a fully migrated database reports in `PRAGMA user_version`.
 * Single writer for tests and tooling that assert "the whole chain ran": a new
 * migration changes this constant and adds one dispatch branch in
 * `runMigrations`, not every test that checks the chain's end state. Each
 * migration function's own `PRAGMA user_version = N` and the dispatch guards
 * stay literal: they ARE the migrations.
 */
export const LATEST_SCHEMA_VERSION = 61;

/**
 * Run database migrations based on PRAGMA user_version.
 * Each migration increments the version number.
 *
 * @param dbPath - Filesystem path of the database, or `:memory:` for an
 *                 in-memory database. Migrations that need to take a
 *                 pre-flight backup (e.g. v19) use this to locate the file
 *                 and skip the backup for in-memory databases.
 */
async function runMigrations(database: Kysely<Database>, dbPath: string): Promise<void> {
  // Get current schema version using PRAGMA user_version
  const result = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = result.rows[0]?.user_version ?? 0;

  logger.info({ currentVersion }, 'Current database schema version');

  // Run migrations based on current version
  if (currentVersion < 1) {
    await migrateToV1(database);
  }

  if (currentVersion < 2) {
    await migrateToV2(database);
  }

  if (currentVersion < 3) {
    await migrateToV3(database);
  }

  if (currentVersion < 4) {
    await migrateToV4(database);
  }

  if (currentVersion < 5) {
    await migrateToV5(database);
  }

  if (currentVersion < 6) {
    await migrateToV6(database);
  }

  if (currentVersion < 7) {
    await migrateToV7(database);
  }

  if (currentVersion < 8) {
    await migrateToV8(database);
  }

  if (currentVersion < 9) {
    await migrateToV9(database);
  }

  if (currentVersion < 10) {
    await migrateToV10(database);
  }

  if (currentVersion < 11) {
    await migrateToV11(database);
  }

  if (currentVersion < 12) {
    await migrateToV12(database);
  }

  if (currentVersion < 13) {
    await migrateToV13(database);
  }

  if (currentVersion < 14) {
    await migrateToV14(database);
  }

  if (currentVersion < 15) {
    await migrateToV15(database);
  }

  if (currentVersion < 16) {
    await migrateToV16(database);
  }

  if (currentVersion < 17) {
    await migrateToV17(database);
  }

  if (currentVersion < 18) {
    await migrateToV18(database);
  }

  if (currentVersion < 19) {
    await migrateToV19(database, dbPath);
  }

  if (currentVersion < 20) {
    await migrateToV20(database);
  }

  if (currentVersion < 21) {
    await migrateToV21(database);
  }

  if (currentVersion < 22) {
    await migrateToV22(database);
  }

  if (currentVersion < 23) {
    await migrateToV23(database);
  }

  if (currentVersion < 24) {
    await migrateToV24(database);
  }

  if (currentVersion < 25) {
    await migrateToV25(database);
  }

  if (currentVersion < 26) {
    await migrateToV26(database);
  }

  if (currentVersion < 27) {
    await migrateToV27(database);
  }

  if (currentVersion < 28) {
    await migrateToV28(database);
  }

  if (currentVersion < 29) {
    await migrateToV29(database);
  }

  if (currentVersion < 30) {
    await migrateToV30(database);
  }

  if (currentVersion < 31) {
    await migrateToV31(database);
  }

  if (currentVersion < 32) {
    await migrateToV32(database);
  }

  if (currentVersion < 33) {
    await migrateToV33(database);
  }

  if (currentVersion < 34) {
    await migrateToV34(database);
  }

  if (currentVersion < 35) {
    await migrateToV35(database);
  }

  if (currentVersion < 36) {
    await migrateToV36(database);
  }

  if (currentVersion < 37) {
    await migrateToV37(database);
  }

  if (currentVersion < 38) {
    await migrateToV38(database);
  }

  if (currentVersion < 39) {
    await migrateToV39(database);
  }

  if (currentVersion < 40) {
    await migrateToV40(database);
  }

  if (currentVersion < 41) {
    await migrateToV41(database);
  }

  if (currentVersion < 42) {
    await migrateToV42(database, dbPath);
  }

  if (currentVersion < 43) {
    await migrateToV43(database, dbPath);
  }

  if (currentVersion < 44) {
    await migrateToV44(database);
  }

  if (currentVersion < 45) {
    await migrateToV45(database);
  }

  if (currentVersion < 46) {
    await migrateToV46(database);
  }

  if (currentVersion < 47) {
    await migrateToV47(database);
  }

  if (currentVersion < 48) {
    await migrateToV48(database);
  }

  if (currentVersion < 49) {
    await migrateToV49(database);
  }

  if (currentVersion < 50) {
    await migrateToV50(database);
  }

  if (currentVersion < 51) {
    await migrateToV51(database);
  }

  if (currentVersion < 52) {
    await migrateToV52(database);
  }

  if (currentVersion < 53) {
    await migrateToV53(database);
  }

  if (currentVersion < 54) {
    await migrateToV54(database);
  }

  if (currentVersion < 55) {
    await migrateToV55(database);
  }

  if (currentVersion < 56) {
    await migrateToV56(database);
  }

  if (currentVersion < 57) {
    await migrateToV57(database);
  }

  if (currentVersion < 58) {
    await migrateToV58(database);
  }

  if (currentVersion < 59) {
    await migrateToV59(database);
  }

  if (currentVersion < 60) {
    await migrateToV60(database);
  }

  if (currentVersion < 61) {
    await migrateToV61(database);
  }
}

/**
 * Migration v1: Create sessions and workers tables.
 */
async function migrateToV1(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v1: Creating sessions and workers tables');

  // Create sessions table
  let sessionsTable = database.schema
    .createTable('sessions')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('type', 'text', (col) => col.notNull())
    .addColumn('location_path', 'text', (col) => col.notNull())
    .addColumn('server_pid', 'integer')
    .addColumn('initial_prompt', 'text')
    .addColumn('title', 'text')
    .addColumn('repository_id', 'text')
    .addColumn('worktree_id', 'text');
  sessionsTable = addDatetime(sessionsTable, 'sessions', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  sessionsTable = addDatetime(sessionsTable, 'sessions', 'updated_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  await sessionsTable.execute();

  // Create workers table
  let workersTable = database.schema
    .createTable('workers')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('session_id', 'text', (col) =>
      col.notNull().references('sessions.id').onDelete('cascade')
    )
    .addColumn('type', 'text', (col) => col.notNull())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('pid', 'integer')
    .addColumn('agent_id', 'text')
    .addColumn('base_commit', 'text');
  workersTable = addDatetime(workersTable, 'workers', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  workersTable = addDatetime(workersTable, 'workers', 'updated_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  await workersTable.execute();

  // Create index for foreign key lookups
  await database.schema
    .createIndex('idx_workers_session_id')
    .ifNotExists()
    .on('workers')
    .column('session_id')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 1`.execute(database);

  logger.info('Migration to v1 completed');
}

/**
 * Migration v2: Create repositories and agents tables.
 */
async function migrateToV2(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v2: Creating repositories and agents tables');

  // Create repositories table
  let repositoriesTable = database.schema
    .createTable('repositories')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('path', 'text', (col) => col.notNull().unique());
  repositoriesTable = addDatetime(
    repositoriesTable,
    'repositories',
    'created_at',
    (col) => col.notNull(),
    { defaultNow: true }
  );
  repositoriesTable = addDatetime(
    repositoriesTable,
    'repositories',
    'updated_at',
    (col) => col.notNull(),
    { defaultNow: true }
  );
  await repositoriesTable.execute();

  // Create agents table
  let agentsTable = database.schema
    .createTable('agents')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('command_template', 'text', (col) => col.notNull())
    .addColumn('continue_template', 'text')
    .addColumn('headless_template', 'text')
    .addColumn('description', 'text')
    .addColumn('is_built_in', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('activity_patterns', 'text');
  agentsTable = addDatetime(agentsTable, 'agents', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  agentsTable = addDatetime(agentsTable, 'agents', 'updated_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  await agentsTable.execute();

  // Update schema version
  await sql`PRAGMA user_version = 2`.execute(database);

  logger.info('Migration to v2 completed');
}

/**
 * Migration v3: Create jobs table for local job queue.
 * This integrates the JobQueue schema into the main migration system.
 */
async function migrateToV3(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v3: Creating jobs table');

  // Create jobs table with all columns matching JobQueue schema
  await database.schema
    .createTable('jobs')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('type', 'text', (col) => col.notNull())
    .addColumn('payload', 'text', (col) => col.notNull())
    .addColumn('status', 'text', (col) => col.notNull().defaultTo('pending'))
    .addColumn('priority', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('attempts', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('max_attempts', 'integer', (col) => col.notNull().defaultTo(5))
    .addColumn('next_retry_at', 'integer', (col) => col.notNull())
    .addColumn('last_error', 'text')
    .addColumn('created_at', 'integer', (col) => col.notNull())
    .addColumn('started_at', 'integer')
    .addColumn('completed_at', 'integer')
    .execute();

  // Create indexes for efficient job queue operations
  await database.schema
    .createIndex('idx_jobs_pending')
    .ifNotExists()
    .on('jobs')
    .columns(['status', 'priority', 'next_retry_at'])
    .execute();

  await database.schema
    .createIndex('idx_jobs_status')
    .ifNotExists()
    .on('jobs')
    .column('status')
    .execute();

  await database.schema
    .createIndex('idx_jobs_type')
    .ifNotExists()
    .on('jobs')
    .column('type')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 3`.execute(database);

  logger.info('Migration to v3 completed');
}

/**
 * Migration v4: Add setup_command column to repositories table.
 * This column stores shell commands to run after creating worktrees.
 */
async function migrateToV4(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v4: Adding setup_command column to repositories');

  // Add setup_command column to repositories table
  await database.schema
    .alterTable('repositories')
    .addColumn('setup_command', 'text')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 4`.execute(database);

  logger.info('Migration to v4 completed');
}

/**
 * Migration v5: Add env_vars column to repositories table.
 * This column stores environment variables in .env format to apply to workers.
 */
async function migrateToV5(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v5: Adding env_vars column to repositories');

  // Add env_vars column to repositories table
  await database.schema
    .alterTable('repositories')
    .addColumn('env_vars', 'text')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 5`.execute(database);

  logger.info('Migration to v5 completed');
}

/**
 * Migration v6: Create repository_slack_integrations table.
 * Stores per-repository Slack integration settings for outbound notifications.
 */
async function migrateToV6(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v6: Creating repository_slack_integrations table');

  // Create repository_slack_integrations table
  let integrationsTable = database.schema
    .createTable('repository_slack_integrations')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('repository_id', 'text', (col) =>
      col.notNull().unique().references('repositories.id').onDelete('cascade')
    )
    .addColumn('webhook_url', 'text', (col) => col.notNull())
    .addColumn('enabled', 'integer', (col) => col.notNull().defaultTo(1));
  integrationsTable = addDatetime(
    integrationsTable,
    'repository_slack_integrations',
    'created_at',
    (col) => col.notNull(),
    { defaultNow: true }
  );
  integrationsTable = addDatetime(
    integrationsTable,
    'repository_slack_integrations',
    'updated_at',
    (col) => col.notNull(),
    { defaultNow: true }
  );
  await integrationsTable.execute();

  // Create index for foreign key lookups
  await database.schema
    .createIndex('idx_repository_slack_integrations_repository_id')
    .ifNotExists()
    .on('repository_slack_integrations')
    .column('repository_id')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 6`.execute(database);

  logger.info('Migration to v6 completed');
}

/**
 * Migration v7: Add description column to repositories table.
 * This column stores a brief description of the repository.
 */
async function migrateToV7(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v7: Adding description column to repositories');

  // Add description column to repositories table
  await database.schema
    .alterTable('repositories')
    .addColumn('description', 'text')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 7`.execute(database);

  logger.info('Migration to v7 completed');
}

/**
 * Migration v8: Create worktrees table.
 * Replaces the JSON-based worktree-indexes.json with a proper database table.
 */
async function migrateToV8(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v8: Creating worktrees table');

  // Create worktrees table
  let worktreesTable = database.schema
    .createTable('worktrees')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('repository_id', 'text', (col) =>
      col.notNull().references('repositories.id').onDelete('cascade')
    )
    .addColumn('path', 'text', (col) => col.notNull().unique())
    .addColumn('index_number', 'integer', (col) => col.notNull());
  worktreesTable = addDatetime(worktreesTable, 'worktrees', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  await worktreesTable.execute();

  // Create index for foreign key lookups
  await database.schema
    .createIndex('idx_worktrees_repository_id')
    .ifNotExists()
    .on('worktrees')
    .column('repository_id')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 8`.execute(database);

  logger.info('Migration to v8 completed');
}

/**
 * Migration v9: Add cleanup_command column to repositories table.
 * This column stores shell commands to run before deleting worktrees.
 */
async function migrateToV9(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v9: Adding cleanup_command column to repositories');

  // Add cleanup_command column to repositories table
  await database.schema
    .alterTable('repositories')
    .addColumn('cleanup_command', 'text')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 9`.execute(database);

  logger.info('Migration to v9 completed');
}

/**
 * Migration v10: Persist built-in agent and add default_agent_id to repositories.
 */
async function migrateToV10(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v10: Persisting built-in agent and adding default_agent_id to repositories');

  // Insert built-in agent (Claude Code) into agents table if not exists
  const now = new Date().toISOString();
  await database
    .insertInto('agents')
    .values({
      id: 'claude-code-builtin',
      name: 'Claude Code',
      command_template: 'claude {{prompt}}',
      continue_template: 'claude -c',
      headless_template: 'claude -p --output-format text {{prompt}}',
      description: 'Anthropic Claude Code - Interactive AI coding assistant',
      is_built_in: 1,
      created_at: new Date(0).toISOString(),
      updated_at: now,
      activity_patterns: null, // Will be synced from code on next startup
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

  // Add default_agent_id column with FK constraint
  await sql`ALTER TABLE repositories ADD COLUMN default_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL`.execute(database);

  await sql`PRAGMA user_version = 10`.execute(database);
  logger.info('Migration to v10 completed');
}

/**
 * Migration v11: Create inbound_event_notifications table.
 * Tracks delivery of inbound events to session/worker targets for idempotency.
 */
async function migrateToV11(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v11: Creating inbound_event_notifications table');

  await database.schema
    .createTable('inbound_event_notifications')
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('job_id', 'text', (col) => col.notNull())
    .addColumn('session_id', 'text', (col) =>
      col.notNull().references('sessions.id').onDelete('cascade')
    )
    .addColumn('worker_id', 'text', (col) => col.notNull())
    .addColumn('handler_id', 'text', (col) => col.notNull())
    .addColumn('event_type', 'text', (col) => col.notNull())
    .addColumn('event_summary', 'text', (col) => col.notNull())
    .addColumn('status', 'text', (col) => col.notNull().defaultTo('pending'))
    .addColumn('created_at', 'text', (col) => col.notNull())
    .addColumn('notified_at', 'text')
    .execute();

  await database.schema
    .createIndex('idx_inbound_notifications_job')
    .on('inbound_event_notifications')
    .column('job_id')
    .execute();

  await database.schema
    .createIndex('idx_inbound_notifications_session_worker')
    .on('inbound_event_notifications')
    .columns(['session_id', 'worker_id'])
    .execute();

  // Unique constraint for idempotency
  await database.schema
    .createIndex('idx_inbound_notifications_unique')
    .on('inbound_event_notifications')
    .columns(['job_id', 'session_id', 'worker_id', 'handler_id'])
    .unique()
    .execute();

  await sql`PRAGMA user_version = 11`.execute(database);
  logger.info('Migration to v11 completed');
}

/**
 * Migration v12: Add paused_at column to sessions table.
 * Tracks when a session was paused. NULL = not paused.
 */
async function migrateToV12(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v12: Adding paused_at column to sessions');

  await database.schema
    .alterTable('sessions')
    .addColumn('paused_at', 'text')
    .execute();

  // Update schema version
  await sql`PRAGMA user_version = 12`.execute(database);

  logger.info('Migration to v12 completed');
}

/**
 * Migration v13: Add parent_session_id and parent_worker_id columns to sessions table.
 * Tracks which session/worker delegated the creation of this session.
 */
async function migrateToV13(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v13: Adding parent_session_id and parent_worker_id to sessions');

  // Use try-catch for idempotency: if a column already exists from a partial
  // previous run, ignore the error and continue with the remaining columns.
  try {
    await database.schema
      .alterTable('sessions')
      .addColumn('parent_session_id', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column parent_session_id already exists, skipping');
  }

  try {
    await database.schema
      .alterTable('sessions')
      .addColumn('parent_worker_id', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column parent_worker_id already exists, skipping');
  }

  await sql`PRAGMA user_version = 13`.execute(database);

  logger.info('Migration to v13 completed');
}

/**
 * Migration v14: Create users table and add created_by column to sessions.
 * The users table provides stable UUID-based identity for session ownership.
 * created_by references users.id and is NULL for pre-multi-user sessions.
 */
async function migrateToV14(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v14: Creating users table and adding created_by to sessions');

  // Create users table
  await database.schema
    .createTable('users')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('os_uid', 'integer')
    .addColumn('username', 'text', (col) => col.notNull())
    .addColumn('home_dir', 'text', (col) => col.notNull())
    .addColumn('created_at', 'text', (col) => col.notNull())
    .addColumn('updated_at', 'text', (col) => col.notNull())
    .execute();

  // Partial unique index: unique os_uid where not null
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_os_uid ON users(os_uid) WHERE os_uid IS NOT NULL`.execute(database);

  // Add created_by column to sessions (references users.id)
  try {
    await database.schema
      .alterTable('sessions')
      .addColumn('created_by', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column created_by already exists, skipping');
  }

  await sql`PRAGMA user_version = 14`.execute(database);

  logger.info('Migration to v14 completed');
}

/**
 * Migration v15: Add base_agent_id column to agents table.
 * Supports agent presets that inherit properties from a base agent.
 */
async function migrateToV15(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v15: Adding base_agent_id to agents');

  try {
    await database.schema
      .alterTable('agents')
      .addColumn('base_agent_id', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column base_agent_id already exists, skipping');
  }

  await sql`PRAGMA user_version = 15`.execute(database);

  logger.info('Migration to v15 completed');
}

async function migrateToV16(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v16: Creating timers table');

  await database.schema
    .createTable('timers')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('session_id', 'text', (col) => col.notNull())
    .addColumn('worker_id', 'text', (col) => col.notNull())
    .addColumn('interval_seconds', 'integer', (col) => col.notNull())
    .addColumn('action', 'text', (col) => col.notNull())
    .addColumn('created_at', 'text', (col) => col.notNull())
    .execute();

  await database.schema
    .createIndex('idx_timers_session_id')
    .ifNotExists()
    .on('timers')
    .column('session_id')
    .execute();

  await sql`PRAGMA user_version = 16`.execute(database);

  logger.info('Migration to v16 completed');
}

/**
 * Migration v17: Create message_templates table.
 */
async function migrateToV17(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v17: Creating message_templates table');

  await database.schema
    .createTable('message_templates')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('title', 'text', (col) => col.notNull())
    .addColumn('content', 'text', (col) => col.notNull())
    .addColumn('sort_order', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('created_at', 'text', (col) => col.notNull().defaultTo(sql`(datetime('now'))`))
    .addColumn('updated_at', 'text', (col) => col.notNull().defaultTo(sql`(datetime('now'))`))
    .execute();

  await sql`PRAGMA user_version = 17`.execute(database);

  logger.info('Migration to v17 completed');
}

/**
 * Migration v18: Add session-data-path scope columns and orphan recovery state.
 *
 * Adds five new columns to the sessions table to support scope-based data path
 * resolution and explicit orphan recovery state. See docs/design/session-data-path.md.
 *
 * After adding columns, backfills existing rows within a single transaction:
 *   - type='quick'    -> data_scope='quick',      data_scope_slug=NULL
 *   - type='worktree' -> data_scope='repository', data_scope_slug=<repositories.name>
 *     (joined via sessions.repository_id), but only when the resolved name
 *     conforms to the slug grammar enforced by `session-data-path.ts`.
 *   - type='worktree' with an unresolvable repository_id -> recovery_state='orphaned',
 *     orphaned_at=<now>, orphaned_reason='migration_unresolved_repository'
 *   - type='worktree' whose joined repository name does not satisfy the slug
 *     grammar -> recovery_state='orphaned', orphaned_at=<now>,
 *     orphaned_reason='migration_invalid_slug'.
 *     Without this, an invalid name would be written verbatim and would later
 *     fail at runtime in `computeSessionDataBaseDir`, corrupting otherwise-
 *     healthy sessions.
 */
async function migrateToV18(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v18: Adding session-data-path scope columns');

  // Idempotent ALTER TABLE ADD COLUMN for each new column.
  const addColumns: Array<{
    name: string;
    add: () => Promise<void>;
  }> = [
    {
      name: 'data_scope',
      add: async () => {
        await database.schema
          .alterTable('sessions')
          .addColumn('data_scope', 'text')
          .execute();
      },
    },
    {
      name: 'data_scope_slug',
      add: async () => {
        await database.schema
          .alterTable('sessions')
          .addColumn('data_scope_slug', 'text')
          .execute();
      },
    },
    {
      name: 'recovery_state',
      add: async () => {
        // NOT NULL with DEFAULT so existing rows receive 'healthy' automatically.
        await sql`ALTER TABLE sessions ADD COLUMN recovery_state TEXT NOT NULL DEFAULT 'healthy'`.execute(database);
      },
    },
    {
      name: 'orphaned_at',
      add: async () => {
        await database.schema
          .alterTable('sessions')
          .addColumn('orphaned_at', 'integer')
          .execute();
      },
    },
    {
      name: 'orphaned_reason',
      add: async () => {
        await database.schema
          .alterTable('sessions')
          .addColumn('orphaned_reason', 'text')
          .execute();
      },
    },
  ];

  for (const { name, add } of addColumns) {
    try {
      await add();
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
      logger.info({ column: name }, 'Column already exists, skipping');
    }
  }

  // Backfill existing rows.
  // Guard: only rows with data_scope IS NULL are touched so that re-running
  // the migration cannot re-orphan rows that were already backfilled, and
  // cannot un-orphan rows that were healthy-at-migration-time.
  const now = Date.now();
  let quickBackfilled = 0;
  let worktreeBackfilledHealthy = 0;
  let worktreeOrphanedUnresolved = 0;
  let worktreeOrphanedInvalidSlug = 0;

  await database.transaction().execute(async (trx) => {
    // Quick sessions: scope='quick', slug=NULL.
    const quickResult = await trx
      .updateTable('sessions')
      .set({ data_scope: 'quick', data_scope_slug: null })
      .where('type', '=', 'quick')
      .where('data_scope', 'is', null)
      .executeTakeFirst();
    quickBackfilled = Number(quickResult.numUpdatedRows ?? 0);

    // Worktree sessions with a resolvable repository: scope='repository', slug=<name>.
    // Load candidates (id + repository_id + repositories.name) first, then
    // partition into resolvable and unresolvable sets.
    const candidates = await trx
      .selectFrom('sessions')
      .leftJoin('repositories', 'repositories.id', 'sessions.repository_id')
      .select([
        'sessions.id as sessionId',
        'sessions.repository_id as repositoryId',
        'repositories.name as repositoryName',
      ])
      .where('sessions.type', '=', 'worktree')
      .where('sessions.data_scope', 'is', null)
      .execute();

    for (const row of candidates) {
      if (row.repositoryName === null || row.repositoryName === undefined) {
        await trx
          .updateTable('sessions')
          .set({
            data_scope: null,
            data_scope_slug: null,
            recovery_state: 'orphaned',
            orphaned_at: now,
            orphaned_reason: 'migration_unresolved_repository',
          })
          .where('id', '=', row.sessionId)
          .execute();
        worktreeOrphanedUnresolved++;
        continue;
      }

      // The repository name is what gets persisted as `data_scope_slug`. If
      // the name does not conform to the slug grammar, writing it verbatim
      // would silently succeed here but would later throw at runtime in
      // `computeSessionDataBaseDir`. Mark the session orphaned instead.
      if (!isValidSlug(row.repositoryName)) {
        await trx
          .updateTable('sessions')
          .set({
            data_scope: null,
            data_scope_slug: null,
            recovery_state: 'orphaned',
            orphaned_at: now,
            orphaned_reason: 'migration_invalid_slug',
          })
          .where('id', '=', row.sessionId)
          .execute();
        worktreeOrphanedInvalidSlug++;
        continue;
      }

      await trx
        .updateTable('sessions')
        .set({ data_scope: 'repository', data_scope_slug: row.repositoryName })
        .where('id', '=', row.sessionId)
        .execute();
      worktreeBackfilledHealthy++;
    }
  });

  await sql`PRAGMA user_version = 18`.execute(database);

  logger.info(
    {
      quickBackfilled,
      worktreeBackfilledHealthy,
      worktreeOrphanedUnresolved,
      worktreeOrphanedInvalidSlug,
    },
    'Migration to v18 completed'
  );
}

/**
 * Migration v19: Add FK constraint to sessions.created_by referencing users(id) ON DELETE SET NULL.
 *
 * SQLite does not support ALTER TABLE ADD CONSTRAINT, so we use the standard
 * table-recreation pattern (https://www.sqlite.org/lang_altertable.html#otheralter).
 * To avoid SQLite ≥ 3.25.0's default "ALTER TABLE RENAME also rewrites foreign-key
 * references in dependent tables" behavior — which would silently rewrite
 * `workers.session_id REFERENCES sessions(id)` to point at `sessions_old` and
 * leave the FK dangling after we drop `sessions_old` — we use the inverse
 * recreate pattern: build the new table under a temporary name, copy data,
 * drop the original table, then rename the new table into place. After the
 * final rename completes, dependent FK declarations still reference `sessions`
 * (the canonical name), and SQLite's RENAME-based FK rewrite leaves them alone
 * because no dependent table references `sessions_new`.
 *
 * Sequence:
 *   1. Pre-flight backup of the database file (skipped for `:memory:`).
 *      A backup failure aborts the migration before any schema change so the
 *      caller can recover from a known-good state.
 *   2. PRAGMA foreign_keys = OFF (must be outside transaction)
 *   3. Snapshot existing index/trigger DDL on the sessions table
 *   4. Inside a transaction:
 *      a. Create sessions_new with the FK constraint
 *      b. Copy all rows from sessions to sessions_new
 *      c. Drop sessions
 *      d. Rename sessions_new to sessions
 *      e. Recreate the captured indexes/triggers
 *      f. PRAGMA foreign_key_check (rolls back on violation)
 *      g. PRAGMA user_version = 19
 *   5. PRAGMA foreign_keys = ON
 *
 * Idempotent: if user_version is already >= 19 the function returns early.
 * pre-v14 NULL `created_by` rows are preserved as NULL — the FK is satisfied
 * by NULL.
 *
 * Note: the hand-written `CREATE TABLE sessions_new` below dropped the two
 * `addDatetime()`-provided ISO8601 CHECK constraints on `created_at` /
 * `updated_at` and changed their DEFAULT from the ISO8601
 * `strftime(...)` expression to the plain `datetime('now')` (no `T`, no
 * `Z`) -- every other `addDatetime()` table kept both; only this rebuild
 * lost them. Corrected by `migrateToV43`.
 *
 * @param database - Kysely database handle to migrate.
 * @param dbPath   - Filesystem path of the database. Defaults to `:memory:`
 *                   so direct test invocations against an in-memory Kysely
 *                   instance opt out of the backup step automatically. When
 *                   called from `runMigrations` against a real file, the
 *                   real path is supplied and a backup is taken.
 *
 * @internal Exported for testing.
 */
export async function migrateToV19(
  database: Kysely<Database>,
  dbPath: string = IN_MEMORY_DB_PATH
): Promise<void> {
  // Idempotency guard: if the migration has already been applied (e.g. on
  // re-run against a v19+ database) return without touching the schema. The
  // production gate in `runMigrations` already prevents this, but the same
  // function is invoked from tests and should be safe to re-run.
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 19) {
    logger.info({ currentVersion }, 'Skipping migration to v19: already applied');
    return;
  }

  // Take a pre-flight backup BEFORE any schema mutation. A copy failure
  // throws and aborts the migration so user_version stays at 18 and the
  // caller can investigate (disk full, permissions, etc.) without a
  // partially-rebuilt sessions table. Skipped for in-memory databases.
  const backupPath = await backupDatabaseFile(database, dbPath, 18, 19);
  if (backupPath !== null) {
    logger.info({ backupPath }, 'Database backup created');
  }

  logger.info('Running migration to v19: Adding FK constraint to sessions.created_by');

  // FK toggling cannot happen inside a transaction. Disable FK enforcement
  // for the duration of the rebuild so the rename/drop steps don't trip on
  // dependent constraints.
  await sql`PRAGMA foreign_keys = OFF`.execute(database);

  try {
    // Snapshot non-automatic indexes and triggers attached to the sessions
    // table BEFORE dropping it. SQLite drops these automatically when the
    // backing table is dropped, so we recreate them after the new table is in
    // place. `sqlite_autoindex%` are implicit (PRIMARY KEY/UNIQUE) and are
    // re-created automatically by the new CREATE TABLE.
    const objectsResult = await sql<{
      type: string;
      name: string;
      sql: string | null;
    }>`
      SELECT type, name, sql
      FROM sqlite_master
      WHERE tbl_name = 'sessions'
        AND type IN ('index', 'trigger')
        AND name NOT LIKE 'sqlite_autoindex%'
    `.execute(database);
    const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

    await database.transaction().execute(async (trx) => {
      // Step 1: create the new table under a temporary name. Column order
      // and types mirror the v18 schema; the only addition is the inline
      // FK clause on `created_by`.
      await sql`
        CREATE TABLE sessions_new (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          location_path TEXT NOT NULL,
          server_pid INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          initial_prompt TEXT,
          title TEXT,
          repository_id TEXT,
          worktree_id TEXT,
          paused_at TEXT,
          parent_session_id TEXT,
          parent_worker_id TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          data_scope TEXT,
          data_scope_slug TEXT,
          recovery_state TEXT NOT NULL DEFAULT 'healthy',
          orphaned_at INTEGER,
          orphaned_reason TEXT
        )
      `.execute(trx);

      // Step 2: copy data. Listing columns explicitly guards against any
      // future column-order drift between the old and new tables.
      await sql`
        INSERT INTO sessions_new (
          id, type, location_path, server_pid, created_at, updated_at,
          initial_prompt, title, repository_id, worktree_id, paused_at,
          parent_session_id, parent_worker_id, created_by, data_scope,
          data_scope_slug, recovery_state, orphaned_at, orphaned_reason
        )
        SELECT
          id, type, location_path, server_pid, created_at, updated_at,
          initial_prompt, title, repository_id, worktree_id, paused_at,
          parent_session_id, parent_worker_id, created_by, data_scope,
          data_scope_slug, recovery_state, orphaned_at, orphaned_reason
        FROM sessions
      `.execute(trx);

      // Step 3: drop the original table. Indexes and triggers attached to it
      // are dropped automatically by SQLite; we recreate them in step 5.
      await sql`DROP TABLE sessions`.execute(trx);

      // Step 4: rename the new table into place. After this rename, any
      // dependent FK declarations (e.g. workers.session_id) continue to
      // reference `sessions` because no dependent table references
      // `sessions_new` — so SQLite's FK-rewrite-on-rename has nothing to do.
      await sql`ALTER TABLE sessions_new RENAME TO sessions`.execute(trx);

      // Step 5: recreate captured indexes/triggers. Each row's `sql` is the
      // exact CREATE statement SQLite stored, so re-executing it restores the
      // object on the rebuilt table.
      for (const obj of objectsToRestore) {
        await sql.raw(obj.sql as string).execute(trx);
      }

      // Step 6: verify the rebuild left no dangling FK references. Performed
      // inside the transaction so any violation triggers a rollback rather
      // than leaving the database in a partially-committed state with a
      // bumped schema version. PRAGMA foreign_key_check is read-only and
      // safe to run within a transaction.
      const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
        PRAGMA foreign_key_check
      `.execute(trx);
      if (fkCheck.rows.length > 0) {
        throw new Error(
          `Foreign key check failed after v19 migration: ${JSON.stringify(fkCheck.rows)}`
        );
      }

      // Step 7: bump the schema version inside the transaction so that a
      // failure anywhere above leaves the version unchanged.
      await sql`PRAGMA user_version = 19`.execute(trx);
    });
  } finally {
    // Always re-enable FK enforcement, even if the migration failed.
    await sql`PRAGMA foreign_keys = ON`.execute(database);
  }

  logger.info('Migration to v19 completed');
}

/**
 * Migration v20: Add `initiated_by` column to sessions.
 *
 * For shared sessions, `created_by` is the shared account (whose OS identity
 * spawns the PTY), and `initiated_by` records the authenticated user who
 * actually clicked "Create shared session" — useful for audit. For personal
 * sessions, `initiated_by` is left NULL (it equals `created_by`, so the
 * distinction is observable in the DB).
 *
 * Nullable text, no FK (see docs/design/shared-orchestrator-session.md
 * §"Schema Notes" item 1).
 *
 * @internal Exported for testing.
 */
export async function migrateToV20(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v20: Adding initiated_by column to sessions');

  try {
    await database.schema
      .alterTable('sessions')
      .addColumn('initiated_by', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column initiated_by already exists, skipping');
  }

  await sql`PRAGMA user_version = 20`.execute(database);

  logger.info('Migration to v20 completed');
}

/**
 * Migration v21: migrate git-diff workers' frozen base_commit hash to the
 * `DEFAULT_FORK_POINT_SPEC` sentinel spec.
 *
 * Previously each git-diff worker froze a resolved merge-base hash in
 * `base_commit`. The new model persists a base *spec* that is re-resolved on
 * every diff so the base tracks the moving fork point. Existing rows hold a
 * frozen hash, so we reset every git-diff worker's `base_commit` to the
 * sentinel.
 *
 * Limitation: a user-pinned explicit base cannot be distinguished from an
 * auto-frozen merge-base at the DB layer, so user-pinned bases are also reset
 * to the default spec. This is an accepted trade-off.
 *
 * Idempotent: re-applying the UPDATE is a no-op once rows already hold the
 * sentinel.
 *
 * @internal Exported for testing.
 */
export async function migrateToV21(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v21: Resetting git-diff workers to default base spec');

  // DEFAULT_FORK_POINT_SPEC sentinel — re-resolves the default fork point fresh
  // on each diff (see packages/shared/src/types/git-diff.ts).
  await database
    .updateTable('workers')
    .set({ base_commit: DEFAULT_FORK_POINT_SPEC })
    .where('type', '=', 'git-diff')
    .where('base_commit', 'is not', null)
    .execute();

  await sql`PRAGMA user_version = 21`.execute(database);

  logger.info('Migration to v21 completed');
}

/**
 * Migration v22: Add embedded-agent support.
 *
 * Adds the nullable `embedded_agent_id` column to the workers table (holds the
 * EmbeddedAgentDefinition id for embedded-agent workers; null for other types)
 * and creates the `embedded_agents` registry table. The workers `pid` column is
 * reused for the agent subprocess pid, so no new pid column is needed.
 *
 * @internal Exported for testing.
 */
export async function migrateToV22(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v22: Adding embedded-agent support');

  try {
    await database.schema
      .alterTable('workers')
      .addColumn('embedded_agent_id', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column embedded_agent_id already exists, skipping');
  }

  await database.schema
    .createTable('embedded_agents')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('provider_base_url', 'text', (col) => col.notNull())
    .addColumn('provider_model', 'text', (col) => col.notNull())
    .addColumn('provider_api_key_ref', 'text')
    .addColumn('system_prompt', 'text')
    .addColumn('max_tool_iterations', 'integer')
    .addColumn('created_by', 'text', (col) => col.notNull())
    .addColumn('created_at', 'text', (col) => col.notNull().defaultTo(sql`(datetime('now'))`))
    .addColumn('updated_at', 'text', (col) => col.notNull().defaultTo(sql`(datetime('now'))`))
    .execute();

  await sql`PRAGMA user_version = 22`.execute(database);

  logger.info('Migration to v22 completed');
}

/**
 * Migration v23: Add `enabled_tools` column to `embedded_agents` (FF-1a
 * builtin-tools policy). Nullable TEXT column holding a JSON-serialized array
 * of enabled builtin tool names; null = the default read-only set applies
 * downstream (subprocess-side), not a specific stored default.
 *
 * @internal Exported for testing.
 */
export async function migrateToV23(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v23: Adding enabled_tools column to embedded_agents');

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('enabled_tools', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column enabled_tools already exists, skipping');
  }

  await sql`PRAGMA user_version = 23`.execute(database);

  logger.info('Migration to v23 completed');
}

/**
 * Migration v24: Add `initial_prompt_delivered` column to `sessions`.
 * Nullable INTEGER (0/1) column tracking whether `initial_prompt` has
 * already been delivered as the session's initial embedded-agent worker's
 * first user message; null for legacy rows predating v24 (treated as "not
 * delivered" by application code).
 *
 * @internal Exported for testing.
 */
export async function migrateToV24(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v24: Adding initial_prompt_delivered column to sessions');

  try {
    await database.schema
      .alterTable('sessions')
      .addColumn('initial_prompt_delivered', 'integer')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column initial_prompt_delivered already exists, skipping');
  }

  await sql`PRAGMA user_version = 24`.execute(database);

  logger.info('Migration to v24 completed');
}

/**
 * Migration v25: Add `instructions` column to `embedded_agents`.
 * Nullable TEXT column holding a JSON-serialized array of opt-in
 * instruction-file paths (EmbeddedAgentDefinition.instructions); null = none
 * configured.
 *
 * @internal Exported for testing.
 */
export async function migrateToV25(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v25: Adding instructions column to embedded_agents');

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('instructions', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column instructions already exists, skipping');
  }

  await sql`PRAGMA user_version = 25`.execute(database);

  logger.info('Migration to v25 completed');
}

/**
 * Migration v26: Add `deliver_initial_prompt_on_activation` column to `workers`.
 * Nullable INTEGER (0/1) column persisting the eligibility marker
 * (`InternalEmbeddedAgentWorker.deliverInitialPromptOnActivation`) for
 * embedded-agent workers; null/0 for non-embedded-agent workers and for
 * legacy embedded-agent rows predating v26 (treated as "not eligible" by
 * application code — same tri-state convention as v24's
 * `initial_prompt_delivered`).
 *
 * @internal Exported for testing.
 */
export async function migrateToV26(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v26: Adding deliver_initial_prompt_on_activation column to workers');

  try {
    await database.schema
      .alterTable('workers')
      .addColumn('deliver_initial_prompt_on_activation', 'integer')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column deliver_initial_prompt_on_activation already exists, skipping');
  }

  await sql`PRAGMA user_version = 26`.execute(database);

  logger.info('Migration to v26 completed');
}

/**
 * Migration v27: Add Context Handoff (Phase A) columns to `embedded_agents`.
 * Nullable columns: `context_window_tokens` (INTEGER, operator-declared model
 * context window, denominator for the usage ratio), `handoff_soft_ratio` /
 * `handoff_hard_ratio` (REAL, 0..1 thresholds), and `handoff_auto` (INTEGER
 * 0/1, matching the `deliver_initial_prompt_on_activation` boolean
 * convention) — the Phase B auto-fire flag, accepted/persisted but NOT read
 * by any Phase A code path. See docs/design/embedded-agent-worker.md
 * "Context Handoff (Phase A)".
 *
 * @internal Exported for testing.
 */
export async function migrateToV27(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v27: Adding Context Handoff (Phase A) columns to embedded_agents');

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('context_window_tokens', 'integer')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column context_window_tokens already exists, skipping');
  }

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('handoff_soft_ratio', 'real')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column handoff_soft_ratio already exists, skipping');
  }

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('handoff_hard_ratio', 'real')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column handoff_hard_ratio already exists, skipping');
  }

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('handoff_auto', 'integer')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column handoff_auto already exists, skipping');
  }

  await sql`PRAGMA user_version = 27`.execute(database);

  logger.info('Migration to v27 completed');
}

/**
 * Migration v28: Create `artifacts` table (HTML Artifacts phase 1).
 *
 * Metadata-only table: `id` (TEXT PK), `user_id` (TEXT NOT NULL, FK
 * `users.id` ON DELETE CASCADE -- cascade rather than sessions.created_by's
 * `SET NULL` because `user_id` is NOT NULL here: an artifact has no
 * meaningful existence without its owner, unlike a session which can
 * survive as an ownerless/legacy row, owner), `title` (TEXT NOT NULL),
 * `created_at` (TEXT NOT NULL), `size_bytes` (INTEGER NOT NULL),
 * `source_session_id` (TEXT, nullable -- provenance only, never used for
 * lookup). The HTML bytes themselves live on disk
 * (`lib/artifact-storage.ts`), not in this table -- cascading the row does
 * NOT delete the file; a future user-deletion path must also sweep
 * `<AGENT_CONSOLE_HOME>/artifacts/<userId>/`. See
 * docs/design/html-artifacts.md §5.1.
 *
 * Unlike `sessions.created_by` (added nullable in v14, then given its FK
 * constraint later in v19 via SQLite's table-recreation dance), `artifacts`
 * is a brand-new table as of this migration, so the FK is declared directly
 * in `createTable` -- no recreation needed.
 *
 * @internal Exported for testing.
 */
export async function migrateToV28(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v28: Creating artifacts table');

  await database.schema
    .createTable('artifacts')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('user_id', 'text', (col) =>
      col.notNull().references('users.id').onDelete('cascade')
    )
    .addColumn('title', 'text', (col) => col.notNull())
    .addColumn('created_at', 'text', (col) => col.notNull())
    .addColumn('size_bytes', 'integer', (col) => col.notNull())
    .addColumn('source_session_id', 'text')
    .execute();

  await database.schema
    .createIndex('idx_artifacts_user_id')
    .ifNotExists()
    .on('artifacts')
    .column('user_id')
    .execute();

  await sql`PRAGMA user_version = 28`.execute(database);

  logger.info('Migration to v28 completed');
}

/**
 * Migration v29: Add `engine`/`is_built_in` to `embedded_agents` (SDK Engine
 * Phase 1, consulted with the Architect 2026-08-17). Docs:
 * docs/design/embedded-agent-sdk-engine.md §3.1/§5.
 *
 * This function is frozen (already applied to production databases); its
 * `'native-loop'` default/backfill value below is historical and describes
 * what v29 actually did. The value was later renamed to `'openai-api'` by
 * migration v32 (#1364) -- see `migrateToV32` below.
 *
 * A TABLE REBUILD, not a plain `ALTER TABLE ADD COLUMN` like v22-27's
 * additions to this same table: `provider_base_url` is currently `NOT NULL`
 * and must become NULLABLE for `claude-sdk` rows (no provider secret crosses
 * the server for that engine -- §3.2), and SQLite cannot relax a NOT NULL
 * constraint in place. Modeled on `migrateToV19`'s table-recreation pattern
 * (create `_new`, copy, drop, rename), simplified because -- unlike
 * `sessions`, which `workers.session_id` references via a real FK --
 * `embedded_agents` has no FK dependents (`workers.embedded_agent_id` is a
 * plain nullable TEXT column, no `REFERENCES` clause), so there is no
 * FK-rewrite-on-rename hazard to route around and no need to toggle
 * `PRAGMA foreign_keys`.
 *
 * New columns: `engine` TEXT NOT NULL DEFAULT 'native-loop' (every pre-v29
 * row predates the SDK engine, so all rows backfill explicitly to
 * 'native-loop' -- `engine` is NOT NULL with no third state), `is_built_in`
 * INTEGER NOT NULL DEFAULT 0 (mirrors `agents.is_built_in`; every pre-v29
 * row is user-created, so all backfill to 0). `provider_base_url` loses its
 * NOT NULL constraint; `provider_model` stays NOT NULL (both engines carry a
 * model).
 *
 * Idempotent: if `user_version` is already >= 29 the function returns early.
 *
 * @internal Exported for testing.
 */
export async function migrateToV29(database: Kysely<Database>): Promise<void> {
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 29) {
    logger.info({ currentVersion }, 'Skipping migration to v29: already applied');
    return;
  }

  logger.info('Running migration to v29: Adding engine/is_built_in to embedded_agents (SDK Engine Phase 1)');

  // Snapshot non-automatic indexes/triggers on embedded_agents before the
  // drop, mirroring migrateToV19's defensive restore step. No such objects
  // exist today, but the pattern stays correct if one is ever added.
  const objectsResult = await sql<{
    type: string;
    name: string;
    sql: string | null;
  }>`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE tbl_name = 'embedded_agents'
      AND type IN ('index', 'trigger')
      AND name NOT LIKE 'sqlite_autoindex%'
  `.execute(database);
  const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

  await database.transaction().execute(async (trx) => {
    await sql`
      CREATE TABLE embedded_agents_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        engine TEXT NOT NULL DEFAULT 'native-loop',
        provider_base_url TEXT,
        provider_model TEXT NOT NULL,
        provider_api_key_ref TEXT,
        system_prompt TEXT,
        max_tool_iterations INTEGER,
        enabled_tools TEXT,
        instructions TEXT,
        context_window_tokens INTEGER,
        handoff_soft_ratio REAL,
        handoff_hard_ratio REAL,
        handoff_auto INTEGER,
        is_built_in INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(trx);

    // Every pre-v29 row predates the SDK engine and was user-created:
    // backfill engine='native-loop', is_built_in=0 explicitly (not left NULL
    // -- engine is NOT NULL with no third state).
    await sql`
      INSERT INTO embedded_agents_new (
        id, name, description, engine, provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        handoff_soft_ratio, handoff_hard_ratio, handoff_auto, is_built_in,
        created_by, created_at, updated_at
      )
      SELECT
        id, name, description, 'native-loop', provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        handoff_soft_ratio, handoff_hard_ratio, handoff_auto, 0,
        created_by, created_at, updated_at
      FROM embedded_agents
    `.execute(trx);

    await sql`DROP TABLE embedded_agents`.execute(trx);
    await sql`ALTER TABLE embedded_agents_new RENAME TO embedded_agents`.execute(trx);

    for (const obj of objectsToRestore) {
      await sql.raw(obj.sql as string).execute(trx);
    }

    const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
      PRAGMA foreign_key_check
    `.execute(trx);
    if (fkCheck.rows.length > 0) {
      throw new Error(
        `Foreign key check failed after v29 migration: ${JSON.stringify(fkCheck.rows)}`
      );
    }

    await sql`PRAGMA user_version = 29`.execute(trx);
  });

  logger.info('Migration to v29 completed');
}

/**
 * Migration v30: Add `sdk_session_id` column to `workers` (SDK Engine Phase
 * 1, consulted with the Architect 2026-08-17). Nullable TEXT column
 * persisting `InternalEmbeddedAgentWorker.sdkSessionId` -- the worker's
 * current Claude Agent SDK session id -- so it survives a server restart.
 * Null for non-embedded-agent workers and for `openai-api` engine
 * embedded-agent workers, which never carry an SDK session. See
 * docs/design/embedded-agent-sdk-engine.md §4 "Process lifetime" row.
 *
 * @internal Exported for testing.
 */
export async function migrateToV30(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v30: Adding sdk_session_id column to workers');

  try {
    await database.schema
      .alterTable('workers')
      .addColumn('sdk_session_id', 'text')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column sdk_session_id already exists, skipping');
  }

  await sql`PRAGMA user_version = 30`.execute(database);

  logger.info('Migration to v30 completed');
}

/**
 * Migration v31: Create `user_notification_cursor` table (Notification
 * Center Phase 1, docs/design/notification-center.md §3/§5). One row per
 * user, `last_seen_at` is a monotonic high-water mark for the bell badge --
 * NOT per-item read state (N2). `user_id` is both the primary key and a FK
 * to `users.id` (`ON DELETE CASCADE`), so a deleted user's cursor row is
 * removed automatically; no separate index is needed since the primary key
 * already indexes `user_id`.
 *
 * Modeled on `migrateToV28`'s "brand-new table, FK declared directly in
 * createTable" pattern -- no table-recreation dance needed since this is a
 * new table, not an alteration of an existing one.
 *
 * @internal Exported for testing.
 */
export async function migrateToV31(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v31: Creating user_notification_cursor table');

  await database.schema
    .createTable('user_notification_cursor')
    .ifNotExists()
    .addColumn('user_id', 'text', (col) =>
      col.primaryKey().references('users.id').onDelete('cascade')
    )
    .addColumn('last_seen_at', 'text', (col) => col.notNull())
    .execute();

  await sql`PRAGMA user_version = 31`.execute(database);

  logger.info('Migration to v31 completed');
}

/**
 * Migration v32: Rename the `embedded_agents.engine` discriminant value
 * `'native-loop'` to `'openai-api'` (#1364). The `'claude-sdk'` engine
 * value is unaffected.
 *
 * A TABLE REBUILD, not a plain value `UPDATE`, mirroring `migrateToV29`'s own
 * table-recreation pattern: SQLite cannot `ALTER` a column's `DEFAULT` in
 * place, and `engine TEXT NOT NULL DEFAULT 'native-loop'` (v29's DDL) would
 * otherwise stay behind after a bare `UPDATE ... SET engine = 'openai-api'`,
 * silently resurrecting the old value on any future insert path that relies
 * on the column default (e.g. `createEmbeddedAgent`'s hardcoded literal is
 * always explicit, but the column default is still part of the schema
 * contract and must not lie about the current value set). The column list is
 * unchanged from v29's final shape -- no migration between v29 and v31
 * touched `embedded_agents`'s columns.
 *
 * Idempotent: if `user_version` is already >= 32 the function returns early.
 *
 * @internal Exported for testing.
 */
export async function migrateToV32(database: Kysely<Database>): Promise<void> {
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 32) {
    logger.info({ currentVersion }, 'Skipping migration to v32: already applied');
    return;
  }

  logger.info("Running migration to v32: Renaming embedded_agents.engine 'native-loop' to 'openai-api'");

  // Snapshot non-automatic indexes/triggers on embedded_agents before the
  // drop, mirroring migrateToV29's defensive restore step. No such objects
  // exist today, but the pattern stays correct if one is ever added.
  const objectsResult = await sql<{
    type: string;
    name: string;
    sql: string | null;
  }>`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE tbl_name = 'embedded_agents'
      AND type IN ('index', 'trigger')
      AND name NOT LIKE 'sqlite_autoindex%'
  `.execute(database);
  const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

  await database.transaction().execute(async (trx) => {
    await sql`
      CREATE TABLE embedded_agents_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        engine TEXT NOT NULL DEFAULT 'openai-api',
        provider_base_url TEXT,
        provider_model TEXT NOT NULL,
        provider_api_key_ref TEXT,
        system_prompt TEXT,
        max_tool_iterations INTEGER,
        enabled_tools TEXT,
        instructions TEXT,
        context_window_tokens INTEGER,
        handoff_soft_ratio REAL,
        handoff_hard_ratio REAL,
        handoff_auto INTEGER,
        is_built_in INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(trx);

    // Rewrite existing 'native-loop' rows to 'openai-api'; 'claude-sdk' rows
    // pass through untouched.
    await sql`
      INSERT INTO embedded_agents_new (
        id, name, description, engine, provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        handoff_soft_ratio, handoff_hard_ratio, handoff_auto, is_built_in,
        created_by, created_at, updated_at
      )
      SELECT
        id, name, description,
        CASE WHEN engine = 'native-loop' THEN 'openai-api' ELSE engine END,
        provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        handoff_soft_ratio, handoff_hard_ratio, handoff_auto, is_built_in,
        created_by, created_at, updated_at
      FROM embedded_agents
    `.execute(trx);

    await sql`DROP TABLE embedded_agents`.execute(trx);
    await sql`ALTER TABLE embedded_agents_new RENAME TO embedded_agents`.execute(trx);

    for (const obj of objectsToRestore) {
      await sql.raw(obj.sql as string).execute(trx);
    }

    const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
      PRAGMA foreign_key_check
    `.execute(trx);
    if (fkCheck.rows.length > 0) {
      throw new Error(
        `Foreign key check failed after v32 migration: ${JSON.stringify(fkCheck.rows)}`
      );
    }

    await sql`PRAGMA user_version = 32`.execute(trx);
  });

  logger.info('Migration to v32 completed');
}

/**
 * Migration v33: Create `bookmarks` table.
 *
 * Additive new table -- no existing table is touched, mirroring
 * `migrateToV28`'s (artifacts table) shape exactly. Unlike `artifacts`,
 * bookmarks have no file-storage component: everything lives in this row.
 *
 * `source_session_id` is provenance only (nullable, no FK to `sessions.id`):
 * a bookmark outlives its source session, deliberately not cascade-deleted
 * when the session is removed.
 *
 * @internal Exported for testing.
 */
export async function migrateToV33(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v33: Creating bookmarks table');

  await database.schema
    .createTable('bookmarks')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('user_id', 'text', (col) =>
      col.notNull().references('users.id').onDelete('cascade')
    )
    .addColumn('source_session_id', 'text')
    .addColumn('url', 'text', (col) => col.notNull())
    .addColumn('title', 'text')
    .addColumn('created_at', 'text', (col) => col.notNull())
    .execute();

  await database.schema
    .createIndex('idx_bookmarks_user_id')
    .ifNotExists()
    .on('bookmarks')
    .column('user_id')
    .execute();

  await sql`PRAGMA user_version = 33`.execute(database);

  logger.info('Migration to v33 completed');
}

/**
 * Migration v34: Add `origin` column to `bookmarks` -- who registered it.
 * `'user'` (registered through the sidebar form) or `'agent'` (registered
 * via an MCP tool call) -- provenance only, never an authorization scope.
 * NOT NULL DEFAULT 'user' backfills every pre-existing row correctly: every
 * row created before this migration was, by construction, human-registered
 * (see docs/design/session-bookmarks.md §4.1).
 *
 * @internal Exported for testing.
 */
export async function migrateToV34(database: Kysely<Database>): Promise<void> {
  logger.info("Running migration to v34: Adding origin column to bookmarks");

  try {
    await sql`ALTER TABLE bookmarks ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column origin already exists, skipping');
  }

  await sql`PRAGMA user_version = 34`.execute(database);

  logger.info('Migration to v34 completed');
}

/**
 * Migration v35: Add `auto_compaction` column to `workers` -- Compaction's
 * per-worker automatic-firing toggle. See
 * docs/design/embedded-agent-worker.md "Compaction".
 *
 * `NOT NULL DEFAULT 1` backfills every pre-existing row to ON, which is what
 * the owner's 2026-08-28 decision means: the swap exists to end the state
 * where a worker has no context management, so shipping the toggle OFF for
 * every worker that already exists would recreate exactly that state.
 *
 * Meaningful for `embedded-agent` workers only; other worker types carry the
 * default and never read it (same convention as `deliver_initial_prompt_on_activation`
 * and `sdk_session_id`, which are likewise type-scoped columns on this table).
 *
 * @internal Exported for testing.
 */
export async function migrateToV35(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v35: Adding auto_compaction column to workers');

  try {
    await sql`ALTER TABLE workers ADD COLUMN auto_compaction INTEGER NOT NULL DEFAULT 1`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column auto_compaction already exists, skipping');
  }

  await sql`PRAGMA user_version = 35`.execute(database);

  logger.info('Migration to v35 completed');
}

/**
 * Migration v36: Replace `embedded_agents`' three Context Handoff columns
 * (`handoff_soft_ratio`, `handoff_hard_ratio`, `handoff_auto`) with a single
 * `compaction_threshold REAL`. See docs/design/embedded-agent-worker.md
 * "Compaction" § Definition config, migration, and forms.
 *
 * SQLite has no portable in-place column drop at the version this project
 * targets, so this follows `migrateToV32`'s table-recreation template for
 * this exact table -- including its index/trigger snapshot-and-restore step
 * and its post-rewrite `foreign_key_check`.
 *
 * **No value is carried across, deliberately.** The soft/hard pair were the
 * two ends of a banner escalation, not a compaction trigger point; mapping
 * either onto `compaction_threshold` would invent a threshold the operator
 * never chose. `handoff_auto` was a per-definition flag that no code path
 * ever read, and its replacement lives on the worker (v35), not here. Every
 * existing definition therefore lands on `compaction_threshold = NULL`,
 * i.e. the `DEFAULT_COMPACTION_THRESHOLD` default.
 *
 * @internal Exported for testing.
 */
export async function migrateToV36(database: Kysely<Database>): Promise<void> {
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 36) {
    logger.info({ currentVersion }, 'Skipping migration to v36: already applied');
    return;
  }

  logger.info('Running migration to v36: Replacing embedded_agents handoff columns with compaction_threshold');

  const objectsResult = await sql<{
    type: string;
    name: string;
    sql: string | null;
  }>`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE tbl_name = 'embedded_agents'
      AND type IN ('index', 'trigger')
      AND name NOT LIKE 'sqlite_autoindex%'
  `.execute(database);
  const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

  await database.transaction().execute(async (trx) => {
    await sql`
      CREATE TABLE embedded_agents_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        engine TEXT NOT NULL DEFAULT 'openai-api',
        provider_base_url TEXT,
        provider_model TEXT NOT NULL,
        provider_api_key_ref TEXT,
        system_prompt TEXT,
        max_tool_iterations INTEGER,
        enabled_tools TEXT,
        instructions TEXT,
        context_window_tokens INTEGER,
        compaction_threshold REAL,
        is_built_in INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(trx);

    await sql`
      INSERT INTO embedded_agents_new (
        id, name, description, engine, provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        compaction_threshold, is_built_in,
        created_by, created_at, updated_at
      )
      SELECT
        id, name, description, engine, provider_base_url, provider_model,
        provider_api_key_ref, system_prompt, max_tool_iterations,
        enabled_tools, instructions, context_window_tokens,
        NULL, is_built_in,
        created_by, created_at, updated_at
      FROM embedded_agents
    `.execute(trx);

    await sql`DROP TABLE embedded_agents`.execute(trx);
    await sql`ALTER TABLE embedded_agents_new RENAME TO embedded_agents`.execute(trx);

    for (const obj of objectsToRestore) {
      await sql.raw(obj.sql as string).execute(trx);
    }

    const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
      PRAGMA foreign_key_check
    `.execute(trx);
    if (fkCheck.rows.length > 0) {
      throw new Error(
        `Foreign key check failed after v36 migration: ${JSON.stringify(fkCheck.rows)}`
      );
    }

    await sql`PRAGMA user_version = 36`.execute(trx);
  });

  logger.info('Migration to v36 completed');
}

/**
 * Migration v37: Add `model` and `reasoning_effort` columns to `workers` --
 * the worker-persisted model/reasoning-effort override (agent-surface.md Ruling
 * 3). See docs/design/agent-surface.md "Model & Reasoning-Effort
 * Parameters".
 *
 * Both nullable TEXT, no DEFAULT (unlike `auto_compaction`'s
 * `NOT NULL DEFAULT 1`): these are genuinely absent-by-default, not
 * boolean-with-a-meaningful-default -- every pre-existing worker row
 * correctly backfills to "no override" (NULL), which is the same as never
 * having set one.
 *
 * Meaningful for `agent` (terminal-agent) workers only; other worker types
 * carry the column but never read it (same convention as `auto_compaction`
 * and `sdk_session_id`, which are likewise type-scoped columns on this
 * table).
 *
 * @internal Exported for testing.
 */
export async function migrateToV37(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v37: Adding model and reasoning_effort columns to workers');

  try {
    await sql`ALTER TABLE workers ADD COLUMN model TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column model already exists, skipping');
  }

  try {
    await sql`ALTER TABLE workers ADD COLUMN reasoning_effort TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column reasoning_effort already exists, skipping');
  }

  await sql`PRAGMA user_version = 37`.execute(database);

  logger.info('Migration to v37 completed');
}

/**
 * Migration v38: Add `context_window_tokens` column to `workers` -- the
 * worker-persisted context-window override (agent-surface.md Ruling 4).
 * See docs/design/agent-surface.md "Model & Reasoning-Effort Parameters".
 *
 * This is a DIFFERENT fact from `embedded_agents.context_window_tokens`
 * (the definition-level default, migration v34/v36): this column is a
 * per-WORKER override, meaningful only when that same worker's `model`
 * column (v37) is also set (Ruling 4 -- a model override with no window of
 * its own means undeclared, never inherited from the definition). See
 * `resolveEffectiveContextWindow` in
 * `packages/server/src/services/embedded-agent-context-window.ts`.
 *
 * Nullable INTEGER, no DEFAULT (same rationale as v37's `model` /
 * `reasoning_effort`): genuinely absent-by-default, not a
 * boolean-with-a-meaningful-default.
 *
 * Meaningful for `embedded-agent` workers only; other worker types carry
 * the column but never read it (same convention as `auto_compaction` and
 * `sdk_session_id`).
 *
 * @internal Exported for testing.
 */
export async function migrateToV38(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v38: Adding context_window_tokens column to workers');

  try {
    await sql`ALTER TABLE workers ADD COLUMN context_window_tokens INTEGER`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column context_window_tokens already exists, skipping');
  }

  await sql`PRAGMA user_version = 38`.execute(database);

  logger.info('Migration to v38 completed');
}

/**
 * Migration v39: Add `provider_supports_images` column to `embedded_agents`.
 * Nullable INTEGER (0/1) column, same null-for-claude-sdk convention as
 * `provider_base_url` / `provider_api_key_ref`: a per-provider capability
 * flag declaring whether the provider can see image content parts.
 * Absent/null/0 all mean "cannot see images" (default).
 *
 * @internal Exported for testing.
 */
export async function migrateToV39(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v39: Adding provider_supports_images column to embedded_agents');

  try {
    await database.schema
      .alterTable('embedded_agents')
      .addColumn('provider_supports_images', 'integer')
      .execute();
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column provider_supports_images already exists, skipping');
  }

  await sql`PRAGMA user_version = 39`.execute(database);

  logger.info('Migration to v39 completed');
}

/**
 * Migration v40: Add `orchestrator_session_id` and `issue_trigger_labels`
 * columns to `repositories`.
 *
 * `orchestrator_session_id` is a nullable FK to `sessions(id)` with
 * `ON DELETE SET NULL` (same idiom as `default_agent_id` -> `agents(id)`,
 * migration v10): when the flagged session's row is deleted, the pointer
 * clears automatically with no application code path to get wrong.
 *
 * `issue_trigger_labels` is a nullable flat comma-separated string, same
 * idiom as `env_vars` (migration v5) -- case-insensitive trimmed match is
 * applied by the reader, not by the schema.
 *
 * @internal Exported for testing.
 */
export async function migrateToV40(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v40: Adding orchestrator_session_id and issue_trigger_labels columns to repositories');

  try {
    await sql`ALTER TABLE repositories ADD COLUMN orchestrator_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column orchestrator_session_id already exists, skipping');
  }

  try {
    await sql`ALTER TABLE repositories ADD COLUMN issue_trigger_labels TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column issue_trigger_labels already exists, skipping');
  }

  await sql`PRAGMA user_version = 40`.execute(database);

  logger.info('Migration to v40 completed');
}

/**
 * Migration v41: Create `repository_orchestrator_sessions` -- moves the
 * repository's designated-Orchestrator pointer from a single nullable
 * column (`repositories.orchestrator_session_id`, v40) to a proper
 * many-to-many join table (see docs/design/shared-orchestrator-session.md, "Designation in multi-user"). A repository now has a SET of
 * designated sessions: any eligible session may add itself and remove
 * itself; nobody's designation is silently moved by someone else's add.
 *
 * CASCADE on both sides:
 *  - `session_id ON DELETE CASCADE` makes the v40 property "a deleted
 *    session's designation disappears" structural -- v40 achieved the same
 *    outcome via `ON DELETE SET NULL` on a single column; here each row IS
 *    a designation, so the row is simply removed with it.
 *  - `repository_id ON DELETE CASCADE` mirrors every other child table of
 *    `repositories` (e.g. `repository_slack_integrations`, migration v22).
 *
 * `repositories.orchestrator_session_id` is deliberately NOT dropped by
 * this migration: it carries a `REFERENCES sessions(id)` constraint, and
 * SQLite's `ALTER TABLE ... DROP COLUMN` refuses to drop a column that
 * participates in a foreign key. The only way to remove it is the
 * v19-style full table rebuild (create `_new`, copy, drop, rename) --
 * worth doing on the production DB only as part of a later migration that
 * already needs a `repositories` rebuild for some other reason, not for
 * this zero-functional-gain cleanup alone; tracked as a follow-up Issue.
 * Dropped by `migrateToV42` below, once such a rebuild was needed.
 * The column's value is backfilled into the new table below and then
 * cleared to NULL so nothing in the running system can ever read a stale
 * value back out of it -- see `mappers.ts`'s `toRepositoryRow` (stops
 * writing it) and `schema.ts`'s updated doc comment on the now-dead
 * column.
 *
 * @internal Exported for testing.
 */
export async function migrateToV41(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v41: Creating repository_orchestrator_sessions table');

  await database.schema
    .createTable('repository_orchestrator_sessions')
    .ifNotExists()
    .addColumn('repository_id', 'text', (col) =>
      col.notNull().references('repositories.id').onDelete('cascade')
    )
    .addColumn('session_id', 'text', (col) =>
      col.notNull().references('sessions.id').onDelete('cascade')
    )
    .addColumn('created_at', 'text', (col) =>
      col.notNull().defaultTo(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
    )
    .addPrimaryKeyConstraint('repository_orchestrator_sessions_pk', ['repository_id', 'session_id'])
    .execute();

  await database.schema
    .createIndex('idx_repository_orchestrator_sessions_session_id')
    .ifNotExists()
    .on('repository_orchestrator_sessions')
    .column('session_id')
    .execute();

  // Backfill: every pre-v41 repository row's single designation (if any)
  // becomes a one-row set. `INSERT OR IGNORE` makes this idempotent under
  // the `currentVersion < 41` dispatch guard being re-run.
  await sql`
    INSERT OR IGNORE INTO repository_orchestrator_sessions (repository_id, session_id)
    SELECT id, orchestrator_session_id FROM repositories WHERE orchestrator_session_id IS NOT NULL
  `.execute(database);

  await sql`UPDATE repositories SET orchestrator_session_id = NULL`.execute(database);

  await sql`PRAGMA user_version = 41`.execute(database);

  logger.info('Migration to v41 completed');
}

/**
 * Migration v42: Drop the dead `orchestrator_session_id` column from
 * `repositories`, deferred from the v41 migration above.
 *
 * SQLite's `ALTER TABLE ... DROP COLUMN` refuses a column that participates
 * in a foreign key, so this is a table rebuild -- the same pattern as
 * `migrateToV19`, including its FK-rewrite-on-rename hazard handling: three
 * child tables (`worktrees`, `repository_slack_integrations`,
 * `repository_orchestrator_sessions`) carry a real FK to `repositories.id`,
 * and only `repositories_new` (never `repositories` itself) is ever renamed,
 * so SQLite's FK-rewrite-on-rename has nothing pointed at it to rewrite.
 *
 * The new table's DDL is copied verbatim from the live schema (read via
 * `SELECT sql FROM sqlite_master WHERE name='repositories'` on a v41
 * database), not re-derived from `schema.ts` (which carries no DEFAULT /
 * UNIQUE / REFERENCES / CHECK information) -- including the two ISO8601
 * CHECK constraints `addDatetime()` has attached to `created_at` /
 * `updated_at` since migration v2. Dropping those constraints during the
 * rebuild would silently weaken an existing validation guarantee, so they
 * are reproduced from the same `NOW_ISO8601` / `ISO8601_GLOB_PATTERN`
 * constants `addDatetime()` itself uses, rather than a second hand-copied
 * literal that could drift from them later.
 *
 * @internal Exported for testing.
 */
export async function migrateToV42(
  database: Kysely<Database>,
  dbPath: string = IN_MEMORY_DB_PATH
): Promise<void> {
  // Idempotency guard: same rationale as migrateToV19's.
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 42) {
    logger.info({ currentVersion }, 'Skipping migration to v42: already applied');
    return;
  }

  // Take a pre-flight backup BEFORE any schema mutation, same rationale as
  // migrateToV19's: a copy failure throws and aborts the migration so
  // user_version stays at 41 and the caller can investigate without a
  // partially-rebuilt repositories table. Skipped for in-memory databases.
  const backupPath = await backupDatabaseFile(database, dbPath, 41, 42);
  if (backupPath !== null) {
    logger.info({ backupPath }, 'Database backup created');
  }

  logger.info('Running migration to v42: Dropping dead orchestrator_session_id column from repositories');

  // FK toggling cannot happen inside a transaction. Disable FK enforcement
  // for the duration of the rebuild so the drop/rename steps don't trip on
  // the three dependent tables' constraints.
  await sql`PRAGMA foreign_keys = OFF`.execute(database);

  try {
    // Snapshot non-automatic indexes and triggers attached to `repositories`
    // BEFORE dropping it, same rationale as migrateToV19's: SQLite drops
    // these automatically when the backing table is dropped, so they are
    // recreated after the new table is in place. There are none today (no
    // explicit index/trigger on `repositories`), but the step is kept so a
    // future one added between now and this migration's execution still
    // survives the rebuild.
    const objectsResult = await sql<{
      type: string;
      name: string;
      sql: string | null;
    }>`
      SELECT type, name, sql
      FROM sqlite_master
      WHERE tbl_name = 'repositories'
        AND type IN ('index', 'trigger')
        AND name NOT LIKE 'sqlite_autoindex%'
    `.execute(database);
    const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

    await database.transaction().execute(async (trx) => {
      // Step 1: create the new table under a temporary name. Column order,
      // types, and every DEFAULT / UNIQUE / REFERENCES / CHECK clause mirror
      // the live v41 schema exactly; the only change is the removal of
      // `orchestrator_session_id`.
      await sql`
        CREATE TABLE repositories_new (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT ${NOW_ISO8601},
          updated_at TEXT NOT NULL DEFAULT ${NOW_ISO8601},
          setup_command TEXT,
          env_vars TEXT,
          description TEXT,
          cleanup_command TEXT,
          default_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
          issue_trigger_labels TEXT,
          CONSTRAINT repositories_created_at_iso8601 CHECK (created_at IS NULL OR created_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}'),
          CONSTRAINT repositories_updated_at_iso8601 CHECK (updated_at IS NULL OR updated_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
        )
      `.execute(trx);

      // Step 2: copy data. Listing columns explicitly guards against any
      // future column-order drift between the old and new tables, and is
      // what actually drops `orchestrator_session_id` -- it is simply not
      // named on either side.
      await sql`
        INSERT INTO repositories_new (
          id, name, path, created_at, updated_at, setup_command, env_vars,
          description, cleanup_command, default_agent_id, issue_trigger_labels
        )
        SELECT
          id, name, path, created_at, updated_at, setup_command, env_vars,
          description, cleanup_command, default_agent_id, issue_trigger_labels
        FROM repositories
      `.execute(trx);

      // Step 3: drop the original table. Indexes and triggers attached to it
      // are dropped automatically by SQLite; we recreate them in step 5.
      await sql`DROP TABLE repositories`.execute(trx);

      // Step 4: rename the new table into place. After this rename, the
      // three dependent FK declarations (worktrees.repository_id,
      // repository_slack_integrations.repository_id,
      // repository_orchestrator_sessions.repository_id) continue to
      // reference `repositories` because no dependent table references
      // `repositories_new` -- so SQLite's FK-rewrite-on-rename has nothing
      // to do.
      await sql`ALTER TABLE repositories_new RENAME TO repositories`.execute(trx);

      // Step 5: recreate captured indexes/triggers. Each row's `sql` is the
      // exact CREATE statement SQLite stored, so re-executing it restores
      // the object on the rebuilt table.
      for (const obj of objectsToRestore) {
        await sql.raw(obj.sql as string).execute(trx);
      }

      // Step 6: verify the rebuild left no dangling FK references. Performed
      // inside the transaction so any violation triggers a rollback rather
      // than leaving the database in a partially-committed state with a
      // bumped schema version. PRAGMA foreign_key_check is read-only and
      // safe to run within a transaction.
      const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
        PRAGMA foreign_key_check
      `.execute(trx);
      if (fkCheck.rows.length > 0) {
        throw new Error(
          `Foreign key check failed after v42 migration: ${JSON.stringify(fkCheck.rows)}`
        );
      }

      // Step 7: bump the schema version inside the transaction so that a
      // failure anywhere above leaves the version unchanged.
      await sql`PRAGMA user_version = 42`.execute(trx);
    });
  } finally {
    // Always re-enable FK enforcement, even if the migration failed.
    await sql`PRAGMA foreign_keys = ON`.execute(database);
  }

  logger.info('Migration to v42 completed');
}

/**
 * Migration v43: restore the two ISO8601 CHECK constraints and the correct
 * ISO8601 DEFAULT expression on `sessions.created_at` / `sessions.updated_at`.
 *
 * Every table built with the `addDatetime()` helper (`sessions`, `workers`,
 * `repositories`, `agents`, `repository_slack_integrations`, `worktrees`)
 * gets, per datetime column, a `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ',
 * 'now'))` plus a `CHECK (<col> IS NULL OR <col> GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')`
 * constraint. `sessions` is the one exception: migration v19's hand-written
 * `CREATE TABLE sessions_new` (needed to add the `created_by` FK constraint,
 * since SQLite has no `ALTER TABLE ADD CONSTRAINT`) reproduced every column
 * except `created_at` / `updated_at`, which it rebuilt with a plain
 * `DEFAULT (datetime('now'))` and no CHECK at all. Every sibling
 * `addDatetime()` table still has both; only `sessions` lost them, silently,
 * since dropping a CHECK constraint has no observable effect until a
 * malformed value is inserted.
 *
 * The new DDL below is the live (post-v20, post-v24) 21-column `sessions`
 * shape with exactly two changes: `created_at` / `updated_at` regain the
 * ISO8601 `DEFAULT`, and two `CONSTRAINT ..._iso8601 CHECK (...)` clauses are
 * appended, both built from the same `ISO8601_GLOB_PATTERN` /
 * `NOW_ISO8601` constants `addDatetime()` itself uses (single source, no
 * hand-copied GLOB literal).
 *
 * Unlike v19/v41 (pure additive rebuilds), this rebuild can fail: existing
 * data may already contain a `created_at` / `updated_at` value that does not
 * match the ISO8601 GLOB shape (e.g. rows written while v19's `datetime('now')`
 * DEFAULT was in effect, or any other non-conforming string). Rather than
 * silently rewriting or dropping that data, this migration runs a pre-flight
 * check for such rows and aborts the migration (throwing, before the table
 * rebuild) if any are found, so an operator can normalize the data first.
 *
 * Sequence (mirrors v19/v41's table-recreation pattern):
 *   1. Pre-flight backup of the database file (skipped for `:memory:`).
 *   2. PRAGMA foreign_keys = OFF (must be outside transaction)
 *   3. Snapshot existing index/trigger DDL on the sessions table
 *   4. Inside a transaction:
 *      a. Pre-flight data check: abort (throw, rolling back the transaction)
 *         if any row's created_at/updated_at does not match the ISO8601 GLOB
 *         shape.
 *      b. Create sessions_new with the two CHECK constraints and the
 *         corrected DEFAULT.
 *      c. Copy all rows from sessions to sessions_new.
 *      d. Drop sessions.
 *      e. Rename sessions_new to sessions.
 *      f. Recreate the captured indexes/triggers.
 *      g. PRAGMA foreign_key_check (rolls back on violation)
 *      h. PRAGMA user_version = 43
 *   5. PRAGMA foreign_keys = ON
 *
 * Idempotent: if user_version is already >= 43 the function returns early.
 *
 * @param database - Kysely database handle to migrate.
 * @param dbPath   - Filesystem path of the database. Defaults to `:memory:`
 *                   so direct test invocations against an in-memory Kysely
 *                   instance opt out of the backup step automatically.
 *
 * @internal Exported for testing.
 */
export async function migrateToV43(
  database: Kysely<Database>,
  dbPath: string = IN_MEMORY_DB_PATH
): Promise<void> {
  // Idempotency guard: mirrors migrateToV19's guard above.
  const versionResult = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
  const currentVersion = versionResult.rows[0]?.user_version ?? 0;
  if (currentVersion >= 43) {
    logger.info({ currentVersion }, 'Skipping migration to v43: already applied');
    return;
  }

  // Take a pre-flight backup BEFORE any schema mutation, same rationale as
  // v19: a copy failure aborts the migration so user_version stays at the
  // pre-migration version and the caller can investigate without a
  // partially-rebuilt sessions table. `currentVersion` (computed above for
  // the idempotency guard) is the actual pre-migration version rather than a
  // hardcoded literal, so the backup filename stays correct whether v43 runs
  // directly after v41 (this branch, today) or after v42 (once the sibling
  // v42 migration lands and this branch rebases).
  const backupPath = await backupDatabaseFile(database, dbPath, currentVersion, 43);
  if (backupPath !== null) {
    logger.info({ backupPath }, 'Database backup created');
  }

  logger.info('Running migration to v43: Restoring ISO8601 CHECK constraints on sessions.created_at/updated_at');

  await sql`PRAGMA foreign_keys = OFF`.execute(database);

  try {
    // Snapshot non-automatic indexes and triggers attached to the sessions
    // table BEFORE dropping it, same as v19/v41.
    const objectsResult = await sql<{
      type: string;
      name: string;
      sql: string | null;
    }>`
      SELECT type, name, sql
      FROM sqlite_master
      WHERE tbl_name = 'sessions'
        AND type IN ('index', 'trigger')
        AND name NOT LIKE 'sqlite_autoindex%'
    `.execute(database);
    const objectsToRestore = objectsResult.rows.filter((row) => row.sql !== null);

    await database.transaction().execute(async (trx) => {
      // Pre-flight data check: unlike v19/v41, this rebuild's new CHECK
      // constraints can reject existing data. Abort before touching the
      // schema rather than silently rewriting or dropping non-conforming
      // rows.
      const preflight = await sql<{ n: number }>`
        SELECT count(*) AS n FROM sessions
        WHERE (created_at IS NOT NULL AND created_at NOT GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
           OR (updated_at IS NOT NULL AND updated_at NOT GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
      `.execute(trx);
      const nonConformingCount = preflight.rows[0]?.n ?? 0;
      if (nonConformingCount > 0) {
        throw new Error(
          `Migration to v43 aborted: ${nonConformingCount} sessions row(s) carry a non-ISO8601 created_at/updated_at; normalize them first (see docs/multi-user-setup-guide.md#v43-pre-flight-normalize-non-iso8601-session-timestamps)`
        );
      }

      // Step 1: create the new table under a temporary name. Column order
      // and types mirror the live (post-v20/v24) sessions schema; the only
      // changes are the corrected DEFAULT on created_at/updated_at and the
      // two appended CHECK constraints.
      await sql`
        CREATE TABLE sessions_new (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          location_path TEXT NOT NULL,
          server_pid INTEGER,
          created_at TEXT NOT NULL DEFAULT ${NOW_ISO8601},
          updated_at TEXT NOT NULL DEFAULT ${NOW_ISO8601},
          initial_prompt TEXT,
          title TEXT,
          repository_id TEXT,
          worktree_id TEXT,
          paused_at TEXT,
          parent_session_id TEXT,
          parent_worker_id TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          data_scope TEXT,
          data_scope_slug TEXT,
          recovery_state TEXT NOT NULL DEFAULT 'healthy',
          orphaned_at INTEGER,
          orphaned_reason TEXT,
          initiated_by TEXT,
          initial_prompt_delivered INTEGER,
          CONSTRAINT sessions_created_at_iso8601 CHECK (created_at IS NULL OR created_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}'),
          CONSTRAINT sessions_updated_at_iso8601 CHECK (updated_at IS NULL OR updated_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
        )
      `.execute(trx);

      // Step 2: copy data. Listing columns explicitly guards against any
      // future column-order drift between the old and new tables.
      await sql`
        INSERT INTO sessions_new (
          id, type, location_path, server_pid, created_at, updated_at,
          initial_prompt, title, repository_id, worktree_id, paused_at,
          parent_session_id, parent_worker_id, created_by, data_scope,
          data_scope_slug, recovery_state, orphaned_at, orphaned_reason,
          initiated_by, initial_prompt_delivered
        )
        SELECT
          id, type, location_path, server_pid, created_at, updated_at,
          initial_prompt, title, repository_id, worktree_id, paused_at,
          parent_session_id, parent_worker_id, created_by, data_scope,
          data_scope_slug, recovery_state, orphaned_at, orphaned_reason,
          initiated_by, initial_prompt_delivered
        FROM sessions
      `.execute(trx);

      // Step 3: drop the original table. Indexes and triggers attached to it
      // are dropped automatically by SQLite; we recreate them in step 5.
      await sql`DROP TABLE sessions`.execute(trx);

      // Step 4: rename the new table into place. As with v19, dependent FK
      // declarations (workers.session_id, inbound_event_notifications.session_id,
      // repository_orchestrator_sessions.session_id) continue to reference
      // `sessions` because no dependent table references `sessions_new`.
      await sql`ALTER TABLE sessions_new RENAME TO sessions`.execute(trx);

      // Step 5: recreate captured indexes/triggers.
      for (const obj of objectsToRestore) {
        await sql.raw(obj.sql as string).execute(trx);
      }

      // Step 6: verify the rebuild left no dangling FK references.
      const fkCheck = await sql<{ table: string; rowid: number; parent: string; fkid: number }>`
        PRAGMA foreign_key_check
      `.execute(trx);
      if (fkCheck.rows.length > 0) {
        throw new Error(
          `Foreign key check failed after v43 migration: ${JSON.stringify(fkCheck.rows)}`
        );
      }

      // Step 7: bump the schema version inside the transaction so that a
      // failure anywhere above (including the pre-flight check) leaves the
      // version unchanged.
      await sql`PRAGMA user_version = 43`.execute(trx);
    });
  } finally {
    // Always re-enable FK enforcement, even if the migration failed.
    await sql`PRAGMA foreign_keys = ON`.execute(database);
  }

  logger.info('Migration to v43 completed');
}

/**
 * Migration v44: create the `mcp_server_permissions` table (epic #1636
 * Phase 5 PR-2, docs/design/embedded-agent-sdk-engine.md §4.5's "the
 * approval record").
 *
 * A NEW table, no rebuild, no existing rows to migrate, no pre-flight
 * backup -- same shape as `migrateToV41`'s `repository_orchestrator_sessions`
 * table above. Column order, types, and constraints reproduce the
 * owner-approved DDL verbatim via the Kysely schema builder:
 *
 * ```sql
 * CREATE TABLE mcp_server_permissions (
 *   id            TEXT PRIMARY KEY,
 *   repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 *   server_name   TEXT NOT NULL,
 *   config_hash   TEXT NOT NULL,
 *   decision      TEXT NOT NULL CHECK (decision IN ('allow','deny')),
 *   decided_by    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 *   created_at    TEXT NOT NULL DEFAULT (...) CHECK (...ISO8601...),
 *   decided_at    TEXT NOT NULL DEFAULT (...) CHECK (...ISO8601...),
 *   CONSTRAINT mcp_server_permissions_key UNIQUE (repository_id, server_name, config_hash)
 * );
 * CREATE INDEX idx_mcp_server_permissions_repository_id ON mcp_server_permissions(repository_id);
 * ```
 *
 * `decided_by` is `ON DELETE CASCADE` (not `SET NULL`, unlike
 * `sessions.created_by`): a permission decision with no accountable actor
 * is not a state worth keeping -- deleting the deciding user removes the
 * decision rather than orphaning it.
 *
 * `created_at` and `decided_at` both get `addDatetime`'s ISO8601 CHECK +
 * DEFAULT, but the two are not populated the same way: `created_at` is the
 * ordinary insert-once DEFAULT, while `decided_at` is ALWAYS supplied
 * explicitly by the repository's `upsert()` (never left to the DEFAULT),
 * so that a repeat decision on the same key can carry it into the
 * `ON CONFLICT ... DO UPDATE SET` clause and move it forward. Both are
 * `Generated<string>` at the `schema.ts` type level regardless -- see that
 * file's doc comment on `McpServerPermissionsTable` for why `Generated<>`
 * only means "optional on insert", not "the app never sets it explicitly".
 *
 * @internal Exported for testing.
 */
export async function migrateToV44(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v44: Creating mcp_server_permissions table');

  let table = database.schema
    .createTable('mcp_server_permissions')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('repository_id', 'text', (col) =>
      col.notNull().references('repositories.id').onDelete('cascade')
    )
    .addColumn('server_name', 'text', (col) => col.notNull())
    .addColumn('config_hash', 'text', (col) => col.notNull())
    .addColumn('decision', 'text', (col) => col.notNull())
    .addCheckConstraint('mcp_server_permissions_decision_check', sql`decision IN ('allow', 'deny')`)
    .addColumn('decided_by', 'text', (col) =>
      col.notNull().references('users.id').onDelete('cascade')
    );

  table = addDatetime(table, 'mcp_server_permissions', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  table = addDatetime(table, 'mcp_server_permissions', 'decided_at', (col) => col.notNull(), {
    defaultNow: true,
  });

  await table
    .addUniqueConstraint('mcp_server_permissions_key', ['repository_id', 'server_name', 'config_hash'])
    .execute();

  await database.schema
    .createIndex('idx_mcp_server_permissions_repository_id')
    .ifNotExists()
    .on('mcp_server_permissions')
    .column('repository_id')
    .execute();

  await sql`PRAGMA user_version = 44`.execute(database);

  logger.info('Migration to v44 completed');
}

/**
 * Migration v45: create the `mcp_server_path_permissions` table (epic #1636
 * Phase 5 PR-2 follow-up -- a quick session has no `repositoryId`, so the
 * v44 `mcp_server_permissions` table cannot key its permission decisions.
 * This is a SIBLING table, keyed by `location_path`
 * (the session's own realpath'd `locationPath`) instead of `repository_id`.
 * `McpPermissionScope` (`lib/mcp-server-permissions.ts`) is the single
 * writer that decides which of the two tables a given session resolves to;
 * this migration does not touch `mcp_server_permissions` at all -- no
 * rebuild, no data migrated between the two.
 *
 * ```sql
 * CREATE TABLE mcp_server_path_permissions (
 *   id            TEXT PRIMARY KEY,
 *   location_path TEXT NOT NULL,
 *   server_name   TEXT NOT NULL,
 *   config_hash   TEXT NOT NULL,
 *   decision      TEXT NOT NULL CHECK (decision IN ('allow','deny')),
 *   decided_by    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 *   created_at    TEXT NOT NULL DEFAULT (...) CHECK (...ISO8601...),
 *   decided_at    TEXT NOT NULL DEFAULT (...) CHECK (...ISO8601...),
 *   CONSTRAINT mcp_server_path_permissions_key UNIQUE (location_path, server_name, config_hash)
 * );
 * CREATE INDEX idx_mcp_server_path_permissions_location_path ON mcp_server_path_permissions(location_path);
 * ```
 *
 * `location_path` has no FK -- unlike `repository_id`, there is no
 * `repositories` row (or any other table) it could reference; a quick
 * session's `locationPath` is an arbitrary filesystem path, not a foreign
 * key. There is therefore no CASCADE analogous to `mcp_server_permissions`'
 * repository-delete CASCADE -- a row here is only ever removed by its
 * `decided_by` user being deleted, same as v44.
 *
 * @internal Exported for testing.
 */
export async function migrateToV45(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v45: Creating mcp_server_path_permissions table');

  let table = database.schema
    .createTable('mcp_server_path_permissions')
    .ifNotExists()
    .addColumn('id', 'text', (col) => col.primaryKey())
    .addColumn('location_path', 'text', (col) => col.notNull())
    .addColumn('server_name', 'text', (col) => col.notNull())
    .addColumn('config_hash', 'text', (col) => col.notNull())
    .addColumn('decision', 'text', (col) => col.notNull())
    .addCheckConstraint('mcp_server_path_permissions_decision_check', sql`decision IN ('allow', 'deny')`)
    .addColumn('decided_by', 'text', (col) =>
      col.notNull().references('users.id').onDelete('cascade')
    );

  table = addDatetime(table, 'mcp_server_path_permissions', 'created_at', (col) => col.notNull(), {
    defaultNow: true,
  });
  table = addDatetime(table, 'mcp_server_path_permissions', 'decided_at', (col) => col.notNull(), {
    defaultNow: true,
  });

  await table
    .addUniqueConstraint('mcp_server_path_permissions_key', ['location_path', 'server_name', 'config_hash'])
    .execute();

  await database.schema
    .createIndex('idx_mcp_server_path_permissions_location_path')
    .ifNotExists()
    .on('mcp_server_path_permissions')
    .column('location_path')
    .execute();

  await sql`PRAGMA user_version = 45`.execute(database);

  logger.info('Migration to v45 completed');
}

/**
 * Migration v46: Adding `disable_claude_ai_connectors` column to `users`
 * (the per-user claude.ai connectors toggle).
 *
 * A per-USER toggle, not a definition or worker field -- deliberately
 * modeled after `workers.auto_compaction` (v35)'s shape, but the opposite
 * default: `NOT NULL DEFAULT 0` because OFF (connectors ON) is what every
 * existing user's connector-using workers already do today. A migration
 * that defaulted this to 1 would silently disable connectors for every
 * account that predates this column, which is not something the toggle's
 * introduction should do on anyone's behalf.
 *
 * @internal Exported for testing.
 */
export async function migrateToV46(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v46: Adding disable_claude_ai_connectors column to users');

  try {
    await sql`ALTER TABLE users ADD COLUMN disable_claude_ai_connectors INTEGER NOT NULL DEFAULT 0`.execute(
      database,
    );
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column disable_claude_ai_connectors already exists, skipping');
  }

  await sql`PRAGMA user_version = 46`.execute(database);

  logger.info('Migration to v46 completed');
}

/**
 * Migration v47: shared-account storage (introduced in Release 1 of the
 * shared-accounts design). At the time this migration landed it ONLY added
 * storage -- session creation and the access-control path still read
 * `AGENT_CONSOLE_SHARED_USERNAME` via `SharedAccountRegistry`. Release 2
 * (docs/design/shared-orchestrator-session.md §"Shared-Account Set and
 * Per-Repository Binding (DB-backed)") wires both tables below into the
 * runtime: `SharedAccountRegistry.createFromDb` builds the registry from
 * `shared_accounts` (the env var is no longer a session-creation source, see
 * `app-context.ts`'s `resolveSharedAccountEnvVarWarnings`), and
 * `routes/worktrees.ts`'s `shared: true` branch consults
 * `repositories.shared_account_user_id` via
 * `RepositoryManager.getSharedAccountUserId` before resolving the bound
 * account through the registry.
 *
 * Two distinct concepts, one migration:
 *
 * - `shared_accounts`: the SET of OS accounts an operator has registered as
 *   usable shared execution identities. One row per registered account,
 *   keyed by `user_id` (the `users.id` this account resolves to). `ON DELETE
 *   CASCADE` on `user_id -> users.id`: a shared account with no backing user
 *   row cannot exist. `created_by` records which user registered the
 *   account (`ON DELETE SET NULL` -- losing the registering user's own
 *   record should not retroactively invalidate the shared account).
 * - `repositories.shared_account_user_id`: a per-repository BINDING to one
 *   of the registered accounts above, consulted by `routes/worktrees.ts`'s
 *   `shared: true` branch via `RepositoryManager.getSharedAccountUserId`
 *   when creating that repository's shared sessions. `ON DELETE RESTRICT`: a
 *   shared account currently bound to a repository cannot be removed from
 *   `shared_accounts` out from under that binding -- the caller must unbind
 *   first.
 *
 * ```sql
 * CREATE TABLE IF NOT EXISTS shared_accounts (
 *   user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 *   created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
 *   created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 * );
 * ALTER TABLE repositories ADD COLUMN shared_account_user_id TEXT REFERENCES shared_accounts(user_id) ON DELETE RESTRICT;
 * ```
 *
 * The DDL above is reproduced verbatim via raw `sql` tagged-template
 * statements rather than Kysely's schema builder, so the migration's actual
 * text stays directly diffable against the owner-approved DDL.
 *
 * @internal Exported for testing.
 */
export async function migrateToV47(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v47: Creating shared_accounts table and repositories.shared_account_user_id');

  await sql`
    CREATE TABLE IF NOT EXISTS shared_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `.execute(database);

  try {
    await sql`ALTER TABLE repositories ADD COLUMN shared_account_user_id TEXT REFERENCES shared_accounts(user_id) ON DELETE RESTRICT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column shared_account_user_id already exists, skipping');
  }

  await sql`PRAGMA user_version = 47`.execute(database);

  logger.info('Migration to v47 completed');
}

/**
 * Migration v48: Add `backoff_factor` and `max_interval_seconds` columns to
 * `timers` -- the exponential-backoff mode of the periodic timer.
 *
 * Existing rows read as `backoff_factor = 1` and `max_interval_seconds = 86400`,
 * i.e. exactly the fixed cadence they had before. No backfill, no table
 * rebuild. Range validation lives in `TimerManager` and the MCP input schema,
 * not in a CHECK constraint.
 *
 * Owner-approved DDL:
 * ```sql
 * ALTER TABLE timers ADD COLUMN backoff_factor REAL NOT NULL DEFAULT 1;
 * ALTER TABLE timers ADD COLUMN max_interval_seconds INTEGER NOT NULL DEFAULT 86400;
 * PRAGMA user_version = 48;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV48(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v48: Adding backoff_factor and max_interval_seconds columns to timers');

  try {
    await sql`ALTER TABLE timers ADD COLUMN backoff_factor REAL NOT NULL DEFAULT 1`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column backoff_factor already exists, skipping');
  }

  try {
    await sql`ALTER TABLE timers ADD COLUMN max_interval_seconds INTEGER NOT NULL DEFAULT 86400`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column max_interval_seconds already exists, skipping');
  }

  await sql`PRAGMA user_version = 48`.execute(database);

  logger.info('Migration to v48 completed');
}

/**
 * Migration v49: Add the nullable `updated_at` column to `artifacts` -- the
 * "Updated <time>" signal of an in-place artifact update
 * (docs/design/html-artifacts.md section 5.4).
 *
 * `NULL` means "never updated"; it stays `NULL` on create. No default, no
 * backfill: existing rows read `NULL`. `size_bytes` (existing column) is
 * rewritten on update, so no DDL for it.
 *
 * Owner-approved DDL:
 * ```sql
 * ALTER TABLE artifacts ADD COLUMN updated_at TEXT;
 * PRAGMA user_version = 49;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV49(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v49: Adding updated_at column to artifacts');

  try {
    await sql`ALTER TABLE artifacts ADD COLUMN updated_at TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column updated_at already exists, skipping');
  }

  await sql`PRAGMA user_version = 49`.execute(database);

  logger.info('Migration to v49 completed');
}

/**
 * Migration v50: Create the `todos` table (human TODO list,
 * docs/design/human-todo-list.md section 3).
 *
 * Additive new table. No foreign keys anywhere: a row outlives its session,
 * and users are never deleted. Seven CHECK constraints pin the invariants
 * the application relies on (closed lists, exactly one creator, an agent
 * creator and a session-scoped item both need a session, a question is
 * always session-scoped).
 *
 * Owner-approved DDL:
 * ```sql
 * CREATE TABLE IF NOT EXISTS todos (
 *   id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
 *   title TEXT NOT NULL, body TEXT NOT NULL, session_id TEXT,
 *   created_worker_id TEXT, created_user_id TEXT, assignee_user_id TEXT,
 *   status TEXT NOT NULL DEFAULT 'open', resolution_text TEXT,
 *   resolved_by_user_id TEXT, resolved_at TEXT,
 *   created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 *   CONSTRAINT todos_kind_check ... (seven CHECKs, see the design doc)
 * );
 * CREATE INDEX IF NOT EXISTS idx_todos_status_assignee ON todos (status, assignee_user_id);
 * CREATE INDEX IF NOT EXISTS idx_todos_session_status ON todos (session_id, status);
 * PRAGMA user_version = 50;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV50(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v50: Creating todos table');

  await sql`
    CREATE TABLE IF NOT EXISTS todos (
      id                   TEXT PRIMARY KEY,
      kind                 TEXT NOT NULL,
      scope                TEXT NOT NULL,
      title                TEXT NOT NULL,
      body                 TEXT NOT NULL,
      session_id           TEXT,
      created_worker_id    TEXT,
      created_user_id      TEXT,
      assignee_user_id     TEXT,
      status               TEXT NOT NULL DEFAULT 'open',
      resolution_text      TEXT,
      resolved_by_user_id  TEXT,
      resolved_at          TEXT,
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      CONSTRAINT todos_kind_check           CHECK (kind IN ('question', 'action')),
      CONSTRAINT todos_scope_check          CHECK (scope IN ('session', 'global')),
      CONSTRAINT todos_status_check         CHECK (status IN ('open', 'done', 'superseded', 'dismissed', 'withdrawn')),
      CONSTRAINT todos_creator_check        CHECK ((created_worker_id IS NOT NULL AND created_user_id IS NULL) OR (created_worker_id IS NULL AND created_user_id IS NOT NULL)),
      CONSTRAINT todos_agent_session_check  CHECK (created_worker_id IS NULL OR session_id IS NOT NULL),
      CONSTRAINT todos_session_scope_check  CHECK (scope <> 'session' OR session_id IS NOT NULL),
      CONSTRAINT todos_question_scope_check CHECK (kind <> 'question' OR scope = 'session')
    )
  `.execute(database);

  await sql`CREATE INDEX IF NOT EXISTS idx_todos_status_assignee ON todos (status, assignee_user_id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_todos_session_status ON todos (session_id, status)`.execute(database);

  await sql`PRAGMA user_version = 50`.execute(database);

  logger.info('Migration to v50 completed');
}

/**
 * Migration v51: Add `resolved_by_worker_id` to `todos` (agent-recorded
 * resolutions, docs/design/human-todo-list.md section 3).
 *
 * One additive nullable column, no default, no backfill, no CHECK: existing
 * rows read `NULL` ("a human resolved it in the UI"); the invariant "set only
 * with status done" is enforced in the repository.
 *
 * Owner-approved DDL:
 * ```sql
 * ALTER TABLE todos ADD COLUMN resolved_by_worker_id TEXT;
 * PRAGMA user_version = 51;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV51(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v51: Adding resolved_by_worker_id column to todos');

  try {
    await sql`ALTER TABLE todos ADD COLUMN resolved_by_worker_id TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column resolved_by_worker_id already exists, skipping');
  }

  await sql`PRAGMA user_version = 51`.execute(database);

  logger.info('Migration to v51 completed');
}

/**
 * Migration v52: Create `todo_comments` and `todo_moves` (human TODO list v3
 * activities, docs/design/human-todo-list.md section 3).
 *
 * Two tables, one timeline: a comment and a move are different shapes, so each
 * has its own columns and CHECKs, and the repository reads both as one ordered
 * thread. Unlike `todos`, both carry a child-to-parent foreign key with
 * `ON DELETE CASCADE` -- a comment or a move has no reason to outlive its item,
 * so the FK is the structural form of "deleted with the item" (a todo outlives
 * its SESSION, which is why `todos` itself has no foreign keys).
 *
 * Owner-approved DDL:
 * ```sql
 * CREATE TABLE IF NOT EXISTS todo_comments (
 *   id              TEXT PRIMARY KEY,
 *   todo_id         TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
 *   actor_user_id   TEXT,
 *   actor_worker_id TEXT,
 *   text            TEXT NOT NULL,
 *   created_at      TEXT NOT NULL,
 *   CONSTRAINT todo_comments_actor_check CHECK ((actor_user_id IS NOT NULL AND actor_worker_id IS NULL) OR (actor_user_id IS NULL AND actor_worker_id IS NOT NULL)),
 *   CONSTRAINT todo_comments_text_check  CHECK (length(text) > 0)
 * );
 * CREATE INDEX IF NOT EXISTS idx_todo_comments_todo_created ON todo_comments (todo_id, created_at);
 * CREATE TABLE IF NOT EXISTS todo_moves (
 *   id                 TEXT PRIMARY KEY,
 *   todo_id            TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
 *   actor_user_id      TEXT,
 *   actor_worker_id    TEXT,
 *   from_session_id    TEXT,
 *   to_session_id      TEXT NOT NULL,
 *   statement          TEXT,
 *   attributed_user_id TEXT,
 *   created_at         TEXT NOT NULL,
 *   CONSTRAINT todo_moves_actor_check       CHECK ((actor_user_id IS NOT NULL AND actor_worker_id IS NULL) OR (actor_user_id IS NULL AND actor_worker_id IS NOT NULL)),
 *   CONSTRAINT todo_moves_statement_check   CHECK (statement IS NULL OR length(statement) > 0),
 *   CONSTRAINT todo_moves_attribution_check CHECK (attributed_user_id IS NULL OR statement IS NOT NULL)
 * );
 * CREATE INDEX IF NOT EXISTS idx_todo_moves_todo_created ON todo_moves (todo_id, created_at);
 * PRAGMA user_version = 52;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV52(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v52: Creating todo_comments and todo_moves tables');

  await sql`
    CREATE TABLE IF NOT EXISTS todo_comments (
      id              TEXT PRIMARY KEY,
      todo_id         TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      actor_user_id   TEXT,
      actor_worker_id TEXT,
      text            TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      CONSTRAINT todo_comments_actor_check CHECK ((actor_user_id IS NOT NULL AND actor_worker_id IS NULL) OR (actor_user_id IS NULL AND actor_worker_id IS NOT NULL)),
      CONSTRAINT todo_comments_text_check  CHECK (length(text) > 0)
    )
  `.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_todo_comments_todo_created ON todo_comments (todo_id, created_at)`.execute(database);

  await sql`
    CREATE TABLE IF NOT EXISTS todo_moves (
      id                 TEXT PRIMARY KEY,
      todo_id            TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      actor_user_id      TEXT,
      actor_worker_id    TEXT,
      from_session_id    TEXT,
      to_session_id      TEXT NOT NULL,
      statement          TEXT,
      attributed_user_id TEXT,
      created_at         TEXT NOT NULL,
      CONSTRAINT todo_moves_actor_check       CHECK ((actor_user_id IS NOT NULL AND actor_worker_id IS NULL) OR (actor_user_id IS NULL AND actor_worker_id IS NOT NULL)),
      CONSTRAINT todo_moves_statement_check   CHECK (statement IS NULL OR length(statement) > 0),
      CONSTRAINT todo_moves_attribution_check CHECK (attributed_user_id IS NULL OR statement IS NOT NULL)
    )
  `.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_todo_moves_todo_created ON todo_moves (todo_id, created_at)`.execute(database);

  await sql`PRAGMA user_version = 52`.execute(database);

  logger.info('Migration to v52 completed');
}

/**
 * Migration v53: every foreign-key column leads an index.
 *
 * SQLite does not index the child side of a foreign key automatically. A parent
 * DELETE (or UPDATE of the referenced key) with `ON DELETE CASCADE`, `SET NULL`
 * or `RESTRICT` therefore scans the whole child table to find the referencing
 * rows. The rule (see the Index rule section of
 * docs/design/sqlite-migration-design.md): every column with a `REFERENCES`
 * clause leads some index. This migration adds the eight indexes that were
 * missing; it is additive only (no table rebuild, no data change) and
 * `IF NOT EXISTS` makes it idempotent.
 *
 * Owner-approved DDL:
 * ```sql
 * CREATE INDEX IF NOT EXISTS idx_mcp_server_path_permissions_decided_by ON mcp_server_path_permissions (decided_by);
 * CREATE INDEX IF NOT EXISTS idx_mcp_server_permissions_decided_by      ON mcp_server_permissions (decided_by);
 * CREATE INDEX IF NOT EXISTS idx_repositories_shared_account_user_id    ON repositories (shared_account_user_id);
 * CREATE INDEX IF NOT EXISTS idx_repositories_default_agent_id          ON repositories (default_agent_id);
 * CREATE INDEX IF NOT EXISTS idx_sessions_created_by                    ON sessions (created_by);
 * CREATE INDEX IF NOT EXISTS idx_shared_accounts_created_by             ON shared_accounts (created_by);
 * CREATE INDEX IF NOT EXISTS idx_todos_assignee_user_id                 ON todos (assignee_user_id);
 * CREATE INDEX IF NOT EXISTS idx_todos_created_user_id                  ON todos (created_user_id);
 * PRAGMA user_version = 53;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV53(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v53: Adding indexes on foreign-key columns');

  await sql`CREATE INDEX IF NOT EXISTS idx_mcp_server_path_permissions_decided_by ON mcp_server_path_permissions (decided_by)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_mcp_server_permissions_decided_by ON mcp_server_permissions (decided_by)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_repositories_shared_account_user_id ON repositories (shared_account_user_id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_repositories_default_agent_id ON repositories (default_agent_id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_created_by ON sessions (created_by)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_shared_accounts_created_by ON shared_accounts (created_by)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_todos_assignee_user_id ON todos (assignee_user_id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_todos_created_user_id ON todos (created_user_id)`.execute(database);

  await sql`PRAGMA user_version = 53`.execute(database);

  logger.info('Migration to v53 completed');
}

/**
 * Migration v54: Add `pause_command` and `resume_command` to `repositories`
 * (shell commands run when a session of the repository is paused / resumed).
 *
 * Both columns are nullable TEXT with no default: existing rows read `NULL`,
 * meaning "no hook configured". The two ALTERs are guarded separately so a
 * run interrupted between them completes on the next start.
 *
 * Owner-approved DDL:
 * ```sql
 * ALTER TABLE repositories ADD COLUMN pause_command TEXT;
 * ALTER TABLE repositories ADD COLUMN resume_command TEXT;
 * PRAGMA user_version = 54;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV54(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v54: Adding pause_command and resume_command columns to repositories');

  try {
    await sql`ALTER TABLE repositories ADD COLUMN pause_command TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column pause_command already exists, skipping');
  }

  try {
    await sql`ALTER TABLE repositories ADD COLUMN resume_command TEXT`.execute(database);
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error;
    logger.info('Column resume_command already exists, skipping');
  }

  await sql`PRAGMA user_version = 54`.execute(database);

  logger.info('Migration to v54 completed');
}

/**
 * Migrate all data from JSON files to SQLite database.
 * Calls individual migration functions for each data type.
 *
 * If any migration fails, the database file is deleted to allow
 * a clean retry on next startup. This prevents partial migration
 * states where some data is in SQLite and some remains in JSON.
 */
export async function migrateFromJson(database: Kysely<Database>): Promise<void> {
  const dbPath = getDbPath();

  try {
    await migrateSessionsFromJson(database);
    await migrateRepositoriesFromJson(database);
    await migrateAgentsFromJson(database);
    await migrateWorktreeIndexesFromJson(database);
  } catch (error) {
    logger.error({ err: error }, 'Migration from JSON failed');
    // Clean up database file for retry on next startup
    try {
      // CRITICAL: Set db = null BEFORE destroy() to prevent race conditions
      // where another caller might get a reference to a destroyed database
      db = null;
      await database.destroy();
      // Side files first: a leftover -wal must never outlive the database it belongs to.
      for (const file of [`${dbPath}-wal`, `${dbPath}-shm`, dbPath]) {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          logger.info({ dbPath: file }, 'Deleted database file after failed migration');
        }
      }
    } catch (cleanupError) {
      logger.error({ err: cleanupError }, 'Failed to clean up database after migration failure');
    }
    throw error;
  }
}

/**
 * Migrate existing sessions from JSON file to SQLite database.
 * This is a one-time migration on first startup after upgrade.
 *
 * If migration fails after starting to write to SQLite, the database file
 * is deleted to allow retry on next startup.
 */
async function migrateSessionsFromJson(database: Kysely<Database>): Promise<void> {
  const configDir = getConfigDir();
  const sessionsJsonPath = path.join(configDir, 'sessions.json');

  // Skip if JSON file doesn't exist
  if (!fs.existsSync(sessionsJsonPath)) {
    logger.debug('No sessions.json found, skipping JSON migration');
    return;
  }

  // Check if we already have data in SQLite
  const existingCount = await database
    .selectFrom('sessions')
    .select(database.fn.count<number>('id').as('count'))
    .executeTakeFirst();

  if (existingCount && existingCount.count > 0) {
    logger.debug({ count: existingCount.count }, 'SQLite already has sessions, skipping JSON migration');
    return;
  }

  // Read and migrate JSON data
  try {
    const jsonContent = fs.readFileSync(sessionsJsonPath, 'utf-8');
    const sessions = JSON.parse(jsonContent) as PersistedSession[];

    if (sessions.length === 0) {
      logger.info('sessions.json is empty, marking as migrated');
      fs.renameSync(sessionsJsonPath, `${sessionsJsonPath}.migrated`);
      return;
    }

    logger.info({ count: sessions.length }, 'Migrating sessions from JSON to SQLite');

    // Use transaction for atomic migration
    await database.transaction().execute(async (trx) => {
      for (const session of sessions) {
        // Insert session
        const sessionRow = toSessionRow(session);
        await trx.insertInto('sessions').values(sessionRow).execute();

        // Insert workers
        for (const worker of session.workers) {
          const workerRow = toWorkerRow(worker, session.id);
          await trx.insertInto('workers').values(workerRow).execute();
        }
      }
    });

    // Rename ONLY after successful transaction
    // If transaction fails, the file is not renamed, allowing retry on next startup
    fs.renameSync(sessionsJsonPath, `${sessionsJsonPath}.migrated`);

    logger.info({ count: sessions.length }, 'Successfully migrated sessions from JSON to SQLite');
  } catch (error) {
    logger.error({ err: error, path: sessionsJsonPath }, 'Failed to migrate sessions from JSON');
    // Let the parent migrateFromJson handle cleanup
    throw error;
  }
}

/**
 * Migrate existing repositories from JSON file to SQLite database.
 */
async function migrateRepositoriesFromJson(database: Kysely<Database>): Promise<void> {
  const configDir = getConfigDir();
  const repositoriesJsonPath = path.join(configDir, 'repositories.json');

  // Skip if JSON file doesn't exist
  if (!fs.existsSync(repositoriesJsonPath)) {
    logger.debug('No repositories.json found, skipping repositories JSON migration');
    return;
  }

  // Check if we already have data in SQLite
  const existingCount = await database
    .selectFrom('repositories')
    .select(database.fn.count<number>('id').as('count'))
    .executeTakeFirst();

  if (existingCount && existingCount.count > 0) {
    logger.debug({ count: existingCount.count }, 'SQLite already has repositories, skipping JSON migration');
    return;
  }

  // Read and migrate JSON data
  try {
    const jsonContent = fs.readFileSync(repositoriesJsonPath, 'utf-8');
    const rawRepositories = JSON.parse(jsonContent) as unknown[];

    if (rawRepositories.length === 0) {
      logger.info('repositories.json is empty, marking as migrated');
      fs.renameSync(repositoriesJsonPath, `${repositoriesJsonPath}.migrated`);
      return;
    }

    // Backward compatibility: transform old field names
    // - registeredAt -> createdAt (renamed in SQLite migration)
    const repositories = rawRepositories.map(
      (item) => transformLegacyFields(item) as PersistedRepository
    );

    logger.info({ count: repositories.length }, 'Migrating repositories from JSON to SQLite');

    // Use transaction for atomic migration
    await database.transaction().execute(async (trx) => {
      for (const repo of repositories) {
        const repoRow = toRepositoryRow(repo);
        await trx.insertInto('repositories').values(repoRow).execute();
      }
    });

    // Rename ONLY after successful transaction
    fs.renameSync(repositoriesJsonPath, `${repositoriesJsonPath}.migrated`);

    logger.info({ count: repositories.length }, 'Successfully migrated repositories from JSON to SQLite');
  } catch (error) {
    logger.error({ err: error, path: repositoriesJsonPath }, 'Failed to migrate repositories from JSON');
    // Let the parent migrateFromJson handle cleanup
    throw error;
  }
}

/**
 * Transform legacy field names for backward compatibility.
 * Used for both agents and repositories during JSON migration.
 * - registeredAt -> createdAt (renamed in SQLite migration)
 */
function transformLegacyFields(item: unknown): unknown {
  if (!item || typeof item !== 'object') {
    return item;
  }

  const obj = item as Record<string, unknown>;

  // Transform registeredAt -> createdAt if present
  if ('registeredAt' in obj && !('createdAt' in obj)) {
    const { registeredAt, ...rest } = obj;
    return { ...rest, createdAt: registeredAt };
  }

  return item;
}

/**
 * Lenient loader schema for the legacy `agents.json`; it is not a persisted
 * shape and is never used for wire validation.
 *
 * The wire schema is strict, but agents.json is internal storage that may carry
 * legacy fields written by older builds; those must be tolerated on load rather
 * than rejecting the whole record. A non-strict `object` schema strips the
 * unknown keys (matching the historical persisted-load behavior).
 */
const PersistedAgentDefinitionSchema = v.object(AgentDefinitionSchema.entries);

/**
 * Migrate existing agents from JSON file to SQLite database.
 * Only custom (non-built-in) agents are migrated.
 */
async function migrateAgentsFromJson(database: Kysely<Database>): Promise<void> {
  const configDir = getConfigDir();
  const agentsJsonPath = path.join(configDir, 'agents.json');

  // Skip if JSON file doesn't exist
  if (!fs.existsSync(agentsJsonPath)) {
    logger.debug('No agents.json found, skipping agents JSON migration');
    return;
  }

  // Check if we already have custom agents in SQLite
  // Note: Built-in agents may already exist from schema migration (v10+),
  // so we only check for custom agents to determine if JSON migration was already done
  const existingCount = await database
    .selectFrom('agents')
    .select(database.fn.count<number>('id').as('count'))
    .where('is_built_in', '=', 0)
    .executeTakeFirst();

  if (existingCount && existingCount.count > 0) {
    logger.debug({ count: existingCount.count }, 'SQLite already has custom agents, skipping JSON migration');
    return;
  }

  // Read and migrate JSON data
  try {
    const jsonContent = fs.readFileSync(agentsJsonPath, 'utf-8');
    const rawAgents = JSON.parse(jsonContent) as unknown[];

    // Validate and filter agents
    const validAgents: AgentDefinition[] = [];
    for (const rawItem of rawAgents) {
      // Backward compatibility: transform old field names
      // - registeredAt -> createdAt (renamed in SQLite migration)
      const item = transformLegacyFields(rawItem);

      // Lenient parse for the one-time JSON -> SQLite migration. See
      // PersistedAgentDefinitionSchema's doc for why a non-strict variant is used.
      const result = v.safeParse(PersistedAgentDefinitionSchema, item);
      if (result.success) {
        const agent = result.output as AgentDefinition;
        // Skip built-in agents - they should never be persisted
        if (!agent.isBuiltIn) {
          validAgents.push(agent);
        }
      } else {
        const agentId = (item as { id?: string })?.id ?? 'unknown';
        logger.warn({ agentId, issues: v.flatten(result.issues) }, 'Skipping invalid agent during migration');
      }
    }

    if (validAgents.length === 0) {
      logger.info('agents.json has no valid custom agents, marking as migrated');
      fs.renameSync(agentsJsonPath, `${agentsJsonPath}.migrated`);
      return;
    }

    logger.info({ count: validAgents.length }, 'Migrating agents from JSON to SQLite');

    // Use transaction for atomic migration
    await database.transaction().execute(async (trx) => {
      for (const agent of validAgents) {
        const agentRow = toAgentRow(agent);
        await trx.insertInto('agents').values(agentRow).execute();
      }
    });

    // Rename ONLY after successful transaction
    fs.renameSync(agentsJsonPath, `${agentsJsonPath}.migrated`);

    logger.info({ count: validAgents.length }, 'Successfully migrated agents from JSON to SQLite');
  } catch (error) {
    logger.error({ err: error, path: agentsJsonPath }, 'Failed to migrate agents from JSON');
    // Let the parent migrateFromJson handle cleanup
    throw error;
  }
}

/**
 * Get org/repo string from a repository path, with fallback to directory basename.
 * Used during migration to locate worktree-indexes.json files.
 */
async function getOrgRepoForMigration(repoPath: string): Promise<string> {
  try {
    const remoteUrl = await getRemoteUrl(repoPath);
    if (remoteUrl) {
      const parsed = parseOrgRepo(remoteUrl);
      if (parsed) return parsed;
    }
  } catch {
    // fallback below
  }
  return path.basename(repoPath);
}

/**
 * Worktree indexes JSON file format.
 * Used for parsing worktree-indexes.json during migration.
 */
interface WorktreeIndexesJson {
  indexes: Record<string, number>;
}

/**
 * Migrate existing worktree indexes from JSON files to SQLite database.
 * Each repository may have its own worktree-indexes.json file.
 *
 * Unlike other migrations, this does not fail the entire migration if one
 * repository fails - it logs the error and continues with other repositories.
 */
async function migrateWorktreeIndexesFromJson(database: Kysely<Database>): Promise<void> {
  // Load all repositories from the database
  const repositories = await database
    .selectFrom('repositories')
    .selectAll()
    .execute();

  if (repositories.length === 0) {
    logger.debug('No repositories found, skipping worktree indexes JSON migration');
    return;
  }

  for (const repo of repositories) {
    try {
      // Per-repository idempotency check: skip if this repo already has worktrees in the DB
      const existingCount = await database
        .selectFrom('worktrees')
        .select(database.fn.count<number>('id').as('count'))
        .where('repository_id', '=', repo.id)
        .executeTakeFirst();

      if (existingCount && existingCount.count > 0) {
        logger.debug({ repositoryId: repo.id, count: existingCount.count }, 'SQLite already has worktrees for this repository, skipping JSON migration');
        continue;
      }

      // Determine org/repo to locate the JSON file
      const orgRepo = await getOrgRepoForMigration(repo.path);
      const worktreeIndexesPath = path.join(getRepositoryDir(orgRepo), 'worktrees', 'worktree-indexes.json');

      // Skip if JSON file doesn't exist for this repository
      if (!fs.existsSync(worktreeIndexesPath)) {
        logger.debug({ repositoryId: repo.id, path: worktreeIndexesPath }, 'No worktree-indexes.json found for repository');
        continue;
      }

      const jsonContent = fs.readFileSync(worktreeIndexesPath, 'utf-8');
      const data = JSON.parse(jsonContent) as WorktreeIndexesJson;

      const entries = Object.entries(data.indexes ?? {});

      if (entries.length === 0) {
        logger.info({ repositoryId: repo.id }, 'worktree-indexes.json is empty, marking as migrated');
        fs.renameSync(worktreeIndexesPath, `${worktreeIndexesPath}.migrated`);
        continue;
      }

      logger.info({ repositoryId: repo.id, count: entries.length }, 'Migrating worktree indexes from JSON to SQLite');

      // Use transaction per repository for atomicity
      await database.transaction().execute(async (trx) => {
        for (const [worktreePath, indexNumber] of entries) {
          await trx.insertInto('worktrees').values({
            id: crypto.randomUUID(),
            repository_id: repo.id,
            path: worktreePath,
            index_number: indexNumber,
          }).execute();
        }
      });

      // Rename ONLY after successful transaction
      fs.renameSync(worktreeIndexesPath, `${worktreeIndexesPath}.migrated`);

      logger.info({ repositoryId: repo.id, count: entries.length }, 'Successfully migrated worktree indexes from JSON to SQLite');
    } catch (error) {
      // Log error but continue with other repositories
      logger.error({ err: error, repositoryId: repo.id }, 'Failed to migrate worktree indexes for repository, continuing with others');
    }
  }
}

/**
 * Migration v55: Create `deferred_worker_notifications`.
 *
 * Holds notifications addressed to a worker of a paused (or pausing) session
 * until the session resumes, when one digest per worker replaces them.
 * `kind` is constrained by the TypeScript type at write time, never by a CHECK
 * (no table rebuild per new kind). `source_id` is polymorphic provenance with no
 * foreign key. `params_json` is the notification seam's `PtyNotificationParams`
 * serialised as-is.
 *
 * Owner-approved DDL (the `created_at` GLOB literal below is what
 * `ISO8601_GLOB_PATTERN` renders; the migration emits it from the constant):
 * ```sql
 * CREATE TABLE IF NOT EXISTS deferred_worker_notifications (
 *   id                  TEXT PRIMARY KEY,
 *   session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 *   worker_id           TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
 *   kind                TEXT NOT NULL,
 *   source_id           TEXT,
 *   params_json         TEXT NOT NULL,
 *   reply_to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
 *   created_at          TEXT NOT NULL,
 *   CONSTRAINT dwn_kind_check       CHECK (length(kind) > 0),
 *   CONSTRAINT dwn_params_check     CHECK (json_valid(params_json)),
 *   CONSTRAINT dwn_created_at_check CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
 * );
 * CREATE INDEX IF NOT EXISTS idx_dwn_session_created ON deferred_worker_notifications (session_id, created_at, id);
 * CREATE INDEX IF NOT EXISTS idx_dwn_worker ON deferred_worker_notifications (worker_id);
 * CREATE INDEX IF NOT EXISTS idx_dwn_reply_to ON deferred_worker_notifications (reply_to_session_id);
 * PRAGMA user_version = 55;
 * ```
 *
 * Arrival order within a millisecond is the implicit rowid; do not add WITHOUT ROWID,
 * and a VACUUM would renumber it.
 *
 * @internal Exported for testing.
 */
export async function migrateToV55(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v55: Creating deferred_worker_notifications table');

  await sql`
    CREATE TABLE IF NOT EXISTS deferred_worker_notifications (
      id                  TEXT PRIMARY KEY,
      session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      worker_id           TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      kind                TEXT NOT NULL,
      source_id           TEXT,
      params_json         TEXT NOT NULL,
      reply_to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      created_at          TEXT NOT NULL,
      CONSTRAINT dwn_kind_check       CHECK (length(kind) > 0),
      CONSTRAINT dwn_params_check     CHECK (json_valid(params_json)),
      CONSTRAINT dwn_created_at_check CHECK (created_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
    )
  `.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_dwn_session_created ON deferred_worker_notifications (session_id, created_at, id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_dwn_worker ON deferred_worker_notifications (worker_id)`.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_dwn_reply_to ON deferred_worker_notifications (reply_to_session_id)`.execute(database);

  await sql`PRAGMA user_version = 55`.execute(database);

  logger.info('Migration to v55 completed');
}

/**
 * Migration v56: Create `inbound_webhook_endpoints` and `inbound_webhook_deliveries`.
 *
 * An endpoint is a signed generic webhook receiver bound to one repository; its
 * `instruction_text` is the multi-line, operator-authored instruction delivered
 * with each message as its own file, stored as-is (line breaks included); the
 * 4000-character length CHECK is a backstop, the REST layer rejects first.
 * `secret` is stored in plaintext because HMAC verification needs
 * it; it is returned only by the create and rotate responses. `previous_secret`
 * stays valid until `previous_secret_expires_at` during a rotation. The deliveries
 * table is the dedupe ledger keyed by the sender's webhook id, and is never pruned.
 *
 * Owner-approved DDL (the GLOB literals below are what `ISO8601_GLOB_PATTERN`
 * renders; the migration emits them from the constant):
 * ```sql
 * CREATE TABLE IF NOT EXISTS inbound_webhook_endpoints (
 *   id                          TEXT PRIMARY KEY,
 *   label                       TEXT NOT NULL,
 *   repository_id               TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 *   instruction_text            TEXT NOT NULL,
 *   secret                      TEXT NOT NULL,
 *   previous_secret             TEXT,
 *   previous_secret_expires_at  TEXT,
 *   created_at                  TEXT NOT NULL,
 *   updated_at                  TEXT NOT NULL,
 *   CONSTRAINT iwe_instruction_text_length_check CHECK (length(instruction_text) <= 4000),
 *   CONSTRAINT iwe_created_at_check CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
 *   CONSTRAINT iwe_updated_at_check CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
 *   CONSTRAINT iwe_previous_secret_expires_at_check CHECK (previous_secret_expires_at IS NULL OR previous_secret_expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
 * );
 * CREATE INDEX IF NOT EXISTS idx_iwe_repository ON inbound_webhook_endpoints (repository_id);
 *
 * CREATE TABLE IF NOT EXISTS inbound_webhook_deliveries (
 *   endpoint_id  TEXT NOT NULL REFERENCES inbound_webhook_endpoints(id) ON DELETE CASCADE,
 *   webhook_id   TEXT NOT NULL,
 *   received_at  TEXT NOT NULL,
 *   PRIMARY KEY (endpoint_id, webhook_id),
 *   CONSTRAINT iwd_received_at_check CHECK (received_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
 * );
 * PRAGMA user_version = 56;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV56(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v56: Creating inbound_webhook_endpoints and inbound_webhook_deliveries tables');

  await sql`
    CREATE TABLE IF NOT EXISTS inbound_webhook_endpoints (
      id                          TEXT PRIMARY KEY,
      label                       TEXT NOT NULL,
      repository_id               TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      instruction_text            TEXT NOT NULL,
      secret                      TEXT NOT NULL,
      previous_secret             TEXT,
      previous_secret_expires_at  TEXT,
      created_at                  TEXT NOT NULL,
      updated_at                  TEXT NOT NULL,
      CONSTRAINT iwe_instruction_text_length_check CHECK (length(instruction_text) <= 4000),
      CONSTRAINT iwe_created_at_check CHECK (created_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}'),
      CONSTRAINT iwe_updated_at_check CHECK (updated_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}'),
      CONSTRAINT iwe_previous_secret_expires_at_check CHECK (previous_secret_expires_at IS NULL OR previous_secret_expires_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
    )
  `.execute(database);
  await sql`CREATE INDEX IF NOT EXISTS idx_iwe_repository ON inbound_webhook_endpoints (repository_id)`.execute(database);

  await sql`
    CREATE TABLE IF NOT EXISTS inbound_webhook_deliveries (
      endpoint_id  TEXT NOT NULL REFERENCES inbound_webhook_endpoints(id) ON DELETE CASCADE,
      webhook_id   TEXT NOT NULL,
      received_at  TEXT NOT NULL,
      PRIMARY KEY (endpoint_id, webhook_id),
      CONSTRAINT iwd_received_at_check CHECK (received_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
    )
  `.execute(database);

  await sql`PRAGMA user_version = 56`.execute(database);

  logger.info('Migration to v56 completed');
}

/**
 * Migration v57: add `inbound_webhook_endpoints.reply_url` and create `inbound_webhook_replies`.
 *
 * `reply_url` is the optional, operator-set address a signed reply is posted to; NULL means replies
 * are refused for the endpoint, so every existing row keeps its behaviour. The replies table holds
 * one row per reply an agent sends through the server (ids, a body hash, counters, timestamps; never
 * the body). Its rows cascade with their delivery row and so with the endpoint, and are not pruned.
 * `session_id` has no foreign key on purpose: a reply row outlives its session, like the deliveries
 * ledger.
 *
 * Owner-approved DDL (the GLOB literals below are what `ISO8601_GLOB_PATTERN`
 * renders; the migration emits them from the constant):
 * ```sql
 * ALTER TABLE inbound_webhook_endpoints
 *   ADD COLUMN reply_url TEXT
 *   CONSTRAINT iwe_reply_url_length_check CHECK (reply_url IS NULL OR length(reply_url) BETWEEN 1 AND 2048);
 *
 * CREATE TABLE IF NOT EXISTS inbound_webhook_replies (
 *   id               TEXT PRIMARY KEY,
 *   endpoint_id      TEXT NOT NULL,
 *   webhook_id       TEXT NOT NULL,
 *   session_id       TEXT NOT NULL,
 *   body_sha256      TEXT NOT NULL,
 *   attempt_count    INTEGER NOT NULL DEFAULT 0,
 *   last_status      INTEGER,
 *   created_at       TEXT NOT NULL,
 *   last_attempt_at  TEXT,
 *   FOREIGN KEY (endpoint_id, webhook_id)
 *     REFERENCES inbound_webhook_deliveries(endpoint_id, webhook_id) ON DELETE CASCADE,
 *   CONSTRAINT iwr_body_sha256_length_check CHECK (length(body_sha256) = 64),
 *   CONSTRAINT iwr_attempt_count_check CHECK (attempt_count >= 0),
 *   CONSTRAINT iwr_created_at_check CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
 *   CONSTRAINT iwr_last_attempt_at_check CHECK (last_attempt_at IS NULL OR last_attempt_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
 * );
 * CREATE INDEX IF NOT EXISTS idx_iwr_delivery_session
 *   ON inbound_webhook_replies (endpoint_id, webhook_id, session_id);
 *
 * PRAGMA user_version = 57;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV57(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v57: Adding inbound_webhook_endpoints.reply_url and creating inbound_webhook_replies');

  // One transaction: the column, the table, the index and the version stamp commit together, so an
  // interrupted run cannot leave `reply_url` added at user_version 56 (a rerun would fail on a duplicate column).
  await database.transaction().execute(async (trx) => {
    await sql`
      ALTER TABLE inbound_webhook_endpoints
        ADD COLUMN reply_url TEXT
        CONSTRAINT iwe_reply_url_length_check CHECK (reply_url IS NULL OR length(reply_url) BETWEEN 1 AND 2048)
    `.execute(trx);

    await sql`
      CREATE TABLE IF NOT EXISTS inbound_webhook_replies (
        id               TEXT PRIMARY KEY,
        endpoint_id      TEXT NOT NULL,
        webhook_id       TEXT NOT NULL,
        session_id       TEXT NOT NULL,
        body_sha256      TEXT NOT NULL,
        attempt_count    INTEGER NOT NULL DEFAULT 0,
        last_status      INTEGER,
        created_at       TEXT NOT NULL,
        last_attempt_at  TEXT,
        FOREIGN KEY (endpoint_id, webhook_id)
          REFERENCES inbound_webhook_deliveries(endpoint_id, webhook_id) ON DELETE CASCADE,
        CONSTRAINT iwr_body_sha256_length_check CHECK (length(body_sha256) = 64),
        CONSTRAINT iwr_attempt_count_check CHECK (attempt_count >= 0),
        CONSTRAINT iwr_created_at_check CHECK (created_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}'),
        CONSTRAINT iwr_last_attempt_at_check CHECK (last_attempt_at IS NULL OR last_attempt_at GLOB '${sql.raw(ISO8601_GLOB_PATTERN)}')
      )
    `.execute(trx);
    await sql`
      CREATE INDEX IF NOT EXISTS idx_iwr_delivery_session
        ON inbound_webhook_replies (endpoint_id, webhook_id, session_id)
    `.execute(trx);

    await sql`PRAGMA user_version = 57`.execute(trx);
  });

  logger.info('Migration to v57 completed');
}

/**
 * Migration v58: Add the nullable `fire_at` column to `timers` -- the one-shot timer.
 *
 * NULL means a repeating timer, which is every existing row. A non-NULL value is a one-shot timer's
 * fire time (UTC, ISO 8601 with Z); its `interval_seconds` is stored as 0 and never read. No
 * backfill, no table rebuild.
 *
 * Owner-approved DDL:
 * ```sql
 * ALTER TABLE timers ADD COLUMN fire_at TEXT;
 * PRAGMA user_version = 58;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV58(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v58: Adding timers.fire_at');

  // One transaction: the column and the version stamp commit together, so an interrupted run cannot
  // leave `fire_at` added at user_version 57 (a rerun would fail on a duplicate column).
  await database.transaction().execute(async (trx) => {
    await sql`ALTER TABLE timers ADD COLUMN fire_at TEXT`.execute(trx);
    await sql`PRAGMA user_version = 58`.execute(trx);
  });

  logger.info('Migration to v58 completed');
}

/**
 * Migration v59: Create `bootstrap_bindings` -- the ties between a bootstrap-config key and the
 * resource the server created or adopted for it.
 *
 * There is no foreign key: `resource_id` points at three tables (repositories, sessions, timers),
 * so a binding whose resource is gone is handled by the apply rules, not by the schema. No backfill.
 *
 * Owner-approved DDL:
 * ```sql
 * CREATE TABLE bootstrap_bindings (
 *   kind TEXT NOT NULL CHECK (kind IN ('repository', 'session', 'timer')),
 *   key TEXT NOT NULL,
 *   resource_id TEXT NOT NULL,
 *   created_at TEXT NOT NULL,
 *   PRIMARY KEY (kind, key)
 * );
 * CREATE UNIQUE INDEX idx_bootstrap_bindings_resource ON bootstrap_bindings(kind, resource_id);
 * PRAGMA user_version = 59;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV59(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v59: Creating bootstrap_bindings');

  // One transaction: the table, its index and the version stamp commit together, so an interrupted
  // run cannot leave the table at user_version 58 (a rerun would fail on "table already exists").
  await database.transaction().execute(async (trx) => {
    await sql`
      CREATE TABLE bootstrap_bindings (
        kind TEXT NOT NULL CHECK (kind IN ('repository', 'session', 'timer')),
        key TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (kind, key)
      )
    `.execute(trx);
    await sql`
      CREATE UNIQUE INDEX idx_bootstrap_bindings_resource ON bootstrap_bindings(kind, resource_id)
    `.execute(trx);
    await sql`PRAGMA user_version = 59`.execute(trx);
  });

  logger.info('Migration to v59 completed');
}

/**
 * Migration v60: Create `conditional_wakeups`, so a conditional wakeup survives
 * a server restart.
 *
 * Additive only. Rollback (manual):
 * ```
 * DROP TABLE conditional_wakeups;
 * PRAGMA user_version = 59;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV60(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v60: Creating conditional_wakeups');

  // One transaction: the table, its index and the version stamp commit together.
  await database.transaction().execute(async (trx) => {
    await sql`
      CREATE TABLE conditional_wakeups (
        id                   TEXT PRIMARY KEY,
        session_id           TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        worker_id            TEXT NOT NULL,
        interval_seconds     INTEGER NOT NULL,
        condition_script     TEXT NOT NULL,
        on_true_message      TEXT NOT NULL,
        timeout_seconds      INTEGER,
        on_timeout_message   TEXT,
        timeout_deadline_at  TEXT,
        timeout_remaining_ms INTEGER,
        request_username     TEXT,
        created_at           TEXT NOT NULL
      )
    `.execute(trx);
    await sql`
      CREATE INDEX idx_conditional_wakeups_session_id ON conditional_wakeups(session_id)
    `.execute(trx);
    await sql`PRAGMA user_version = 60`.execute(trx);
  });

  logger.info('Migration to v60 completed');
}

/**
 * Migration v61: Add `sessions.paused_origin`, who paused a paused session.
 * Nullable, no backfill: rows paused before it stay null.
 *
 * Rollback (manual):
 * ```
 * ALTER TABLE sessions DROP COLUMN paused_origin;
 * PRAGMA user_version = 60;
 * ```
 *
 * @internal Exported for testing.
 */
export async function migrateToV61(database: Kysely<Database>): Promise<void> {
  logger.info('Running migration to v61: Adding paused_origin column to sessions');

  // One transaction: a rerun after an interrupted run would fail on a duplicate column.
  await database.transaction().execute(async (trx) => {
    await sql`ALTER TABLE sessions ADD COLUMN paused_origin TEXT`.execute(trx);
    await sql`PRAGMA user_version = 61`.execute(trx);
  });

  logger.info('Migration to v61 completed');
}
