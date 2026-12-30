/**
 * What the server does about another process holding the database file.
 *
 * `bun:sqlite` is synchronous: while a statement waits for a lock, the whole
 * server stands still, for at most `DATABASE_BUSY_TIMEOUT_MS`.
 */
import { CompiledQuery, type DatabaseConnection, type Driver } from 'kysely';
import { BunSqliteDialect } from 'kysely-bun-sqlite';
import type { Database as BunDatabase } from 'bun:sqlite';
import { createLogger } from '../lib/logger.js';

/** How long one statement waits for another process's lock. */
export const DATABASE_BUSY_TIMEOUT_MS = 2000;

const SLOW_STATEMENT_MS = 200;

const logger = createLogger('database');

export interface StatementTiming {
  now: () => number;
  warn: (fields: { durationMs: number; statement: string }, message: string) => void;
}

const defaultTiming: StatementTiming = {
  now: () => performance.now(),
  warn: (fields, message) => logger.warn(fields, message),
};

type DatabaseBusyError = Error & { code: string; busyWaitedMs?: number };

/** The `SQLITE_BUSY*` error in `err` or its `cause` chain. */
export function findDatabaseBusyError(err: unknown): DatabaseBusyError | undefined {
  const seen = new Set<unknown>();
  for (let current = err; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if ('code' in current && typeof current.code === 'string' && current.code.startsWith('SQLITE_BUSY')) {
      return current as DatabaseBusyError;
    }
  }
  return undefined;
}

export function isDatabaseBusyError(err: unknown): boolean {
  return findDatabaseBusyError(err) !== undefined;
}

function timedConnection(inner: DatabaseConnection, timing: StatementTiming): DatabaseConnection {
  return {
    async executeQuery<R>(query: CompiledQuery) {
      const startedAt = timing.now();
      try {
        return await inner.executeQuery<R>(query);
      } catch (err) {
        const busy = findDatabaseBusyError(err);
        if (busy) {
          busy.busyWaitedMs = Math.round(timing.now() - startedAt);
          busy.message = `database is locked: another process holds the database (waited ${busy.busyWaitedMs} ms)`;
        }
        throw err;
      } finally {
        const durationMs = timing.now() - startedAt;
        if (durationMs >= SLOW_STATEMENT_MS) {
          // The first keyword only: SQL text and parameters can carry user data.
          const statement = /^\s*([a-z]+)/i.exec(query.sql)?.[1].toLowerCase() ?? 'unknown';
          timing.warn({ durationMs: Math.round(durationMs), statement }, 'Slow database statement');
        }
      }
    },
    streamQuery: (query, chunkSize) => inner.streamQuery(query, chunkSize),
  };
}

export class LockAwareSqliteDialect extends BunSqliteDialect {
  readonly #timing: StatementTiming;

  constructor(database: BunDatabase, timing: StatementTiming = defaultTiming) {
    super({ database });
    this.#timing = timing;
  }

  override createDriver(): Driver {
    const inner = super.createDriver();
    // The inner driver has exactly one connection, so one wrapper serves every acquire.
    let connection: DatabaseConnection | undefined;
    return {
      init: () => inner.init(),
      acquireConnection: async () => {
        const acquired = await inner.acquireConnection();
        connection ??= timedConnection(acquired, this.#timing);
        return connection;
      },
      // A deferred transaction that reads and then writes fails at once against
      // another writer, without waiting. Taking the write lock at BEGIN waits.
      beginTransaction: async (conn) => {
        await conn.executeQuery(CompiledQuery.raw('begin immediate'));
      },
      commitTransaction: (conn) => inner.commitTransaction(conn),
      rollbackTransaction: (conn) => inner.rollbackTransaction(conn),
      releaseConnection: (conn) => inner.releaseConnection(conn),
      destroy: () => inner.destroy(),
    };
  }
}
