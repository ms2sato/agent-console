import { describe, test, expect, afterEach } from 'bun:test';
import { Database as BunDatabase } from 'bun:sqlite';
import { Kysely, sql } from 'kysely';
import { isDatabaseBusyError, LockAwareSqliteDialect, type StatementTiming } from '../sqlite-lock-handling.js';

describe('slow statement warning', () => {
  let db: Kysely<unknown> | undefined;

  afterEach(async () => {
    await db?.destroy();
    db = undefined;
  });

  /** A database on which every statement appears to take `durationMs`. */
  async function openWithStatementsTaking(durationMs: number) {
    const lines: Parameters<StatementTiming['warn']>[] = [];
    let clock = 0;
    let step = 0;
    db = new Kysely<unknown>({
      dialect: new LockAwareSqliteDialect(new BunDatabase(':memory:'), {
        now: () => (clock += step),
        warn: (...line) => lines.push(line),
      }),
    });
    await sql`CREATE TABLE private_notes (body TEXT)`.execute(db);
    step = durationMs;
    return { db, lines };
  }

  const insertSecret = (database: Kysely<unknown>) =>
    sql`insert into private_notes (body) values (${'/home/someone/secret'})`.execute(database);

  test('199 ms logs nothing', async () => {
    const { db, lines } = await openWithStatementsTaking(199);

    await insertSecret(db);

    expect(lines).toEqual([]);
  });

  test('200 ms logs one line with the duration and the first keyword only', async () => {
    const { db, lines } = await openWithStatementsTaking(200);

    await insertSecret(db);

    // Exact equality: no SQL text, parameter, path or error object can be in the line.
    expect(lines).toEqual([[{ durationMs: 200, statement: 'insert' }, 'Slow database statement']]);
  });

  test('a failing statement is timed too', async () => {
    const { db, lines } = await openWithStatementsTaking(250);

    await expect(sql`delete from missing_table`.execute(db)).rejects.toThrow('missing_table');

    expect(lines).toEqual([[{ durationMs: 250, statement: 'delete' }, 'Slow database statement']]);
  });

  test('BEGIN, COMMIT and ROLLBACK are timed', async () => {
    const { db, lines } = await openWithStatementsTaking(200);

    await db.transaction().execute(async () => {});
    await expect(
      db.transaction().execute(async () => {
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    expect(lines.map(([fields]) => fields.statement)).toEqual(['begin', 'commit', 'begin', 'rollback']);
  });
});

describe('isDatabaseBusyError', () => {
  const withCode = (code: string) => Object.assign(new Error('failed'), { code });

  test('matches every SQLITE_BUSY code, also through the cause chain', () => {
    expect(isDatabaseBusyError(withCode('SQLITE_BUSY'))).toBe(true);
    expect(isDatabaseBusyError(withCode('SQLITE_BUSY_SNAPSHOT'))).toBe(true);
    expect(isDatabaseBusyError(new Error('outer', { cause: new Error('inner', { cause: withCode('SQLITE_BUSY') }) }))).toBe(true);
  });

  test('matches nothing else', () => {
    expect(isDatabaseBusyError(withCode('SQLITE_CORRUPT'))).toBe(false);
    expect(isDatabaseBusyError(new Error('database is locked'))).toBe(false);
    expect(isDatabaseBusyError({ code: 'SQLITE_BUSY' })).toBe(false);
    expect(isDatabaseBusyError(undefined)).toBe(false);
  });

  test('ends on a cause cycle', () => {
    const error = new Error('self');
    error.cause = error;

    expect(isDatabaseBusyError(error)).toBe(false);
  });
});
