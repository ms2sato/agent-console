import {
  DATABASE_BUSY_TIMEOUT_MS,
  findDatabaseBusyError,
  findDatabaseReadonlyError,
} from '../database/sqlite-lock-handling.js';

/** What the operator reads on stderr when the application cannot be initialized. */
export function describeStartupFailure(err: unknown, dbPath: string): string[] {
  return ['', 'APPLICATION INITIALIZATION FAILED', '', ...describeCause(err, dbPath), ''];
}

function describeCause(err: unknown, dbPath: string): string[] {
  const busy = findDatabaseBusyError(err);
  if (busy) {
    return [
      `Another process holds the database (waited ${busy.busyWaitedMs ?? DATABASE_BUSY_TIMEOUT_MS} ms). Close whatever has data.db`,
      'open (a backup or an SQL tool) and start the server again. Nothing is wrong',
      'with the file; do not delete it.',
    ];
  }
  if (findDatabaseReadonlyError(err)) {
    return [
      'The server cannot write to the database. A file next to data.db (data.db-wal or',
      'data.db-shm) may belong to another account, usually because a tool opened the',
      'database while the server was stopped. Fix the owner of those files and start the',
      'server again. Do not delete them: they can hold data.',
    ];
  }
  return [
    'The application could not be initialized. The cause is in the log line above.',
    'Common causes: no free disk space, a permission problem, a damaged database file.',
    '',
    'Do not delete data.db to fix this: it holds every session. If the file may be',
    'damaged, stop here. Stop every program that has the database open, then copy',
    'data.db to another place TOGETHER WITH whichever of data.db-wal, data.db-shm',
    'and data.db-journal exist beside it: recent rows can be in data.db-wal only.',
    'Or follow "Taking a backup" or "Restoring a backup" in',
    'docs/multi-user-setup-guide.md.',
    `Database file: ${dbPath}`,
  ];
}
