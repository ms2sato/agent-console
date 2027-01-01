import { describe, test, expect } from 'bun:test';
import { describeStartupFailure } from '../startup-failure.js';

const DB_PATH = '/srv/agent-console/data.db';

const busyError = (extra: { busyWaitedMs?: number } = {}) =>
  Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', ...extra });

const lockText = (waitedMs: number) => `
APPLICATION INITIALIZATION FAILED

Another process holds the database (waited ${waitedMs} ms). Close whatever has data.db
open (a backup or an SQL tool) and start the server again. Nothing is wrong
with the file; do not delete it.
`;

describe('describeStartupFailure', () => {
  test('a busy error gives the lock text with the time waited, also when wrapped', () => {
    const wrapped = new Error('migration failed', { cause: busyError({ busyWaitedMs: 2013 }) });

    expect(describeStartupFailure(wrapped, DB_PATH).join('\n')).toBe(lockText(2013));
  });

  test('a busy error without a measured time names the configured wait', () => {
    expect(describeStartupFailure(busyError(), DB_PATH).join('\n')).toBe(lockText(2000));
  });

  const readonlyText = `
APPLICATION INITIALIZATION FAILED

The server cannot write to the database. A file next to data.db (data.db-wal or
data.db-shm) may belong to another account, usually because a tool opened the
database while the server was stopped. Fix the owner of those files and start the
server again. Do not delete them: they can hold data.
`;

  test('a read-only error gives the ownership text, for every SQLITE_READONLY code, also when wrapped', () => {
    for (const code of ['SQLITE_READONLY', 'SQLITE_READONLY_DIRECTORY']) {
      const readonly = Object.assign(new Error('attempt to write a readonly database'), { code });
      for (const error of [readonly, new Error('migration failed', { cause: readonly })]) {
        expect(describeStartupFailure(error, DB_PATH).join('\n')).toBe(readonlyText);
      }
    }
  });

  test('a busy error anywhere in the chain wins over a read-only one', () => {
    const readonly = Object.assign(new Error('readonly'), { code: 'SQLITE_READONLY' });
    const busy = busyError({ busyWaitedMs: 2001 });
    const outerReadonly = Object.assign(new Error('readonly', { cause: busy }), { code: 'SQLITE_READONLY' });
    const outerBusy = Object.assign(new Error('database is locked', { cause: readonly }), {
      code: 'SQLITE_BUSY',
      busyWaitedMs: 2001,
    });

    for (const error of [outerReadonly, outerBusy]) {
      expect(describeStartupFailure(error, DB_PATH).join('\n')).toBe(lockText(2001));
    }
  });

  test('any other error gives the general text, with no delete command', () => {
    for (const error of [new Error('disk I/O error'), 'not an error', undefined]) {
      expect(describeStartupFailure(error, DB_PATH).join('\n')).toBe(`
APPLICATION INITIALIZATION FAILED

The application could not be initialized. The cause is in the log line above.
Common causes: no free disk space, a permission problem, a damaged database file.

Do not delete data.db to fix this: it holds every session. If the file may be
damaged, stop here. Stop every program that has the database open, then copy
data.db to another place TOGETHER WITH whichever of data.db-wal, data.db-shm
and data.db-journal exist beside it: recent rows can be in data.db-wal only.
Or follow "Taking a backup" or "Restoring a backup" in
docs/multi-user-setup-guide.md.
Database file: ${DB_PATH}
`);
    }
  });

  test('the general text names every side file to copy with data.db', () => {
    const text = describeStartupFailure(new Error('disk I/O error'), DB_PATH).join('\n');

    for (const sideFile of ['data.db-wal', 'data.db-shm', 'data.db-journal']) {
      expect(text).toContain(sideFile);
    }
  });
});
