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

  test('any other error gives the general text, with no delete command', () => {
    for (const error of [new Error('disk I/O error'), 'not an error', undefined]) {
      expect(describeStartupFailure(error, DB_PATH).join('\n')).toBe(`
APPLICATION INITIALIZATION FAILED

The application could not be initialized. The cause is in the log line above.
Common causes: no free disk space, a permission problem, a damaged database file.

Do not delete data.db to fix this: it holds every session. If the file may be
damaged, stop here and copy it to another place before trying anything else.
Database file: ${DB_PATH}
`);
    }
  });
});
