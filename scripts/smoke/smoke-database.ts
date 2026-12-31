/**
 * How a smoke opens the database of the server it is running against.
 *
 * Not an entry point. It loads the server's logger, so a smoke that checks
 * NODE_ENV itself imports this after the check.
 */
import { Database } from 'bun:sqlite';
import { DATABASE_BUSY_TIMEOUT_MS } from '../../packages/server/src/database/sqlite-lock-handling.js';

/** A statement that meets the server's lock waits for it instead of failing with SQLITE_BUSY. */
export function openSmokeDatabase(dbPath: string, mode: 'read' | 'write' = 'read'): Database {
  const database = mode === 'read' ? new Database(dbPath, { readonly: true }) : new Database(dbPath);
  database.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
  return database;
}
