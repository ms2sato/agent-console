/**
 * Switching a database file to WAL, in which a reader no longer stops a writer.
 *
 * The mode is stored in the file, and the switch is best effort: where it
 * cannot be made, one warn line says so and the server runs in the mode the
 * file already has.
 */
import type { Database as BunDatabase } from 'bun:sqlite';
import { createLogger } from '../lib/logger.js';
import { DATABASE_BUSY_TIMEOUT_MS, isDatabaseBusyError } from './sqlite-lock-handling.js';

/** Older versions have a WAL bug that can corrupt a database. */
const MINIMUM_SQLITE_VERSION = '3.51.3';
/** Total time for the switch, the waits inside SQLite included. */
const SWITCH_BOUND_MS = 2000;
const RETRY_SLEEP_MS = 100;

const logger = createLogger('database');

export interface JournalModeLog {
  info: (fields: Record<string, string>, message: string) => void;
  warn: (fields: Record<string, string>, message: string) => void;
}

const defaultLog: JournalModeLog = {
  info: (fields, message) => logger.info(fields, message),
  warn: (fields, message) => logger.warn(fields, message),
};

function isOlderVersion(version: string, minimum: string): boolean {
  return version.localeCompare(minimum, undefined, { numeric: true }) < 0;
}

function readValue(database: BunDatabase, statement: string): string {
  const prepared = database.prepare<Record<string, string>, []>(statement);
  try {
    return Object.values(prepared.get() ?? {})[0] ?? 'unknown';
  } finally {
    prepared.finalize();
  }
}

/** The mode the file has now, or `unknown` while another process keeps it from being read. */
function currentJournalMode(database: BunDatabase): string {
  database.run('PRAGMA busy_timeout = 0');
  try {
    return readValue(database, 'PRAGMA journal_mode');
  } catch (err) {
    if (!isDatabaseBusyError(err)) throw err;
    return 'unknown';
  }
}

/**
 * Ask for WAL, trying again while another process holds the database. SQLite
 * waits by itself for some locks and refuses others at once, so each attempt
 * gets only the time that is left.
 */
function requestWal(database: BunDatabase): string {
  const startedAt = performance.now();
  const remainingMs = () => SWITCH_BOUND_MS - (performance.now() - startedAt);
  for (;;) {
    database.run(`PRAGMA busy_timeout = ${Math.max(0, Math.round(remainingMs()))}`);
    try {
      return readValue(database, 'PRAGMA journal_mode = WAL');
    } catch (err) {
      if (!isDatabaseBusyError(err)) throw err;
      if (remainingMs() <= RETRY_SLEEP_MS) return currentJournalMode(database);
      Bun.sleepSync(RETRY_SLEEP_MS);
    }
  }
}

/** Leaves `busy_timeout` at `DATABASE_BUSY_TIMEOUT_MS`. Not for an in-memory database. */
export function switchToWal(
  database: BunDatabase,
  {
    sqliteVersion = readValue(database, 'SELECT sqlite_version()'),
    log = defaultLog,
  }: { sqliteVersion?: string; log?: JournalModeLog } = {},
): void {
  const versionTooOld = isOlderVersion(sqliteVersion, MINIMUM_SQLITE_VERSION);
  let mode: string;
  try {
    mode = versionTooOld ? currentJournalMode(database) : requestWal(database);
  } finally {
    database.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
  }

  if (mode === 'wal' && !versionTooOld) {
    log.info({ event: 'database_journal_mode', mode }, 'Database journal mode');
    return;
  }
  log.warn(
    {
      event: 'database_journal_mode',
      requested: 'wal',
      mode,
      ...(versionTooOld && { reason: 'sqlite_version' }),
    },
    // Only an old SQLite leaves a file that is already in WAL on this path.
    mode === 'wal'
      ? 'The database file is in WAL mode and this SQLite is older than the supported version'
      : 'WAL was not switched on; the database stays in its old journal mode until the next start',
  );
}
