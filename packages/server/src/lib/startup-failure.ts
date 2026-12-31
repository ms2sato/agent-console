import { DATABASE_BUSY_TIMEOUT_MS, findDatabaseBusyError } from '../database/sqlite-lock-handling.js';

/** What the operator reads on stderr when the application cannot be initialized. */
export function describeStartupFailure(err: unknown, dbPath: string): string[] {
  const busy = findDatabaseBusyError(err);
  const body = busy
    ? [
        `Another process holds the database (waited ${busy.busyWaitedMs ?? DATABASE_BUSY_TIMEOUT_MS} ms). Close whatever has data.db`,
        'open (a backup or an SQL tool) and start the server again. Nothing is wrong',
        'with the file; do not delete it.',
      ]
    : [
        'The application could not be initialized. The cause is in the log line above.',
        'Common causes: no free disk space, a permission problem, a damaged database file.',
        '',
        'Do not delete data.db to fix this: it holds every session. If the file may be',
        'damaged, stop here and copy it to another place before trying anything else.',
        `Database file: ${dbPath}`,
      ];
  return ['', 'APPLICATION INITIALIZATION FAILED', '', ...body, ''];
}
