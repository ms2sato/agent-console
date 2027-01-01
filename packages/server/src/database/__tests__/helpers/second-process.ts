/**
 * Second processes for the database real-process tests, so that the locks and
 * the files left behind are the operating system's. Everything a child needs
 * arrives as command-line arguments. `bun:sqlite` blocks the calling process
 * while it waits, so a child announces on stdout when it is ready.
 */

/** `exclusive` also keeps readers out, outside WAL. */
export type LockKind = 'read' | 'write' | 'exclusive';

const LOCK_HOLDER_SCRIPT = `
  const { Database } = require('bun:sqlite');
  const [dbPath, kind, holdMs] = Bun.argv.slice(1);
  const db = new Database(dbPath);
  db.run('PRAGMA busy_timeout = 5000');
  db.run({ read: 'BEGIN', write: 'BEGIN IMMEDIATE', exclusive: 'BEGIN EXCLUSIVE' }[kind]);
  if (kind === 'read') {
    const select = db.prepare('SELECT count(*) FROM probe');
    select.get();
    select.finalize();
  }
  console.log('locked');
  setTimeout(() => { db.run('COMMIT'); db.close(true); }, Number(holdMs));
`;

/** Runs one statement, waiting for a lock if it has to. */
const STATEMENT_SCRIPT = `
  const { Database } = require('bun:sqlite');
  const [dbPath, statement] = Bun.argv.slice(1);
  const db = new Database(dbPath);
  db.run('PRAGMA busy_timeout = 5000');
  console.log('writing');
  db.run(statement);
`;

/** Commits rows that stay in -wal, then lives until the caller kills it. */
const WAL_WRITER_SCRIPT = `
  const { Database } = require('bun:sqlite');
  const [dbPath, rows] = Bun.argv.slice(1);
  const db = new Database(dbPath);
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA wal_autocheckpoint = 0');
  db.run('CREATE TABLE probe (value INTEGER)');
  for (let value = 0; value < Number(rows); value++) db.run('INSERT INTO probe VALUES (?)', [value]);
  console.log('written');
  setInterval(() => {}, 1000);
`;

function command(script: string, args: string[]): string[] {
  return [process.execPath, '-e', script, ...args];
}

function spawnScript(script: string, args: string[]) {
  return Bun.spawn(command(script, args), { stdout: 'pipe', stderr: 'inherit' });
}

/** Announces `locked`; releases the lock by itself after `holdMs`. */
export function spawnLockHolder(dbPath: string, kind: LockKind, holdMs: number) {
  return spawnScript(LOCK_HOLDER_SCRIPT, [dbPath, kind, String(holdMs)]);
}

/** Announces `writing`, runs `statement` and closes. */
export function spawnStatement(dbPath: string, statement: string) {
  return spawnScript(`${STATEMENT_SCRIPT}\n  db.close(true);`, [dbPath, statement]);
}

function outputOf(argv: string[]): string {
  const result = Bun.spawnSync(argv, { stderr: 'inherit' });
  if (result.exitCode !== 0) throw new Error(`second process failed: ${argv[0]}`);
  return result.stdout.toString().trim();
}

/**
 * Reads with the system's `sqlite3` tool, which opens and closes for real. It
 * is another build of SQLite than Bun's, and an older one: it removes -wal on
 * close as soon as nothing holds a lock on the database file.
 */
export function readWithSqliteTool(dbPath: string, query: string): string {
  if (Bun.which('sqlite3') === null) {
    throw new Error('This test needs the `sqlite3` command-line tool, and it is not on PATH.');
  }
  return outputOf(['sqlite3', dbPath, query]);
}

/** Opens through the real opener, writes `probe` rows 1 and 2, closes and exits. */
const CLEAN_STOP_SCRIPT = `
  const [connectionModule, dbPath] = Bun.argv.slice(1);
  const { createDatabaseForTest } = await import(connectionModule);
  const db = await createDatabaseForTest(dbPath);
  await db.schema.createTable('probe').addColumn('value', 'integer').execute();
  await db.insertInto('probe').values([{ value: 1 }, { value: 2 }]).execute();
  await db.destroy();
  process.exit(0);
`;

export async function writeAndStopCleanly(dbPath: string): Promise<void> {
  const connectionModule = new URL('../../connection.ts', import.meta.url).pathname;
  const child = Bun.spawn(command(CLEAN_STOP_SCRIPT, [connectionModule, dbPath]), {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`second process ended with ${exitCode}`);
}

/** Announces `written`; the caller ends it. */
export function spawnWalWriter(dbPath: string, rows: number) {
  return spawnScript(WAL_WRITER_SCRIPT, [dbPath, String(rows)]);
}

export async function waitForOutput(child: ReturnType<typeof spawnScript>, marker: string): Promise<void> {
  const reader = child.stdout.getReader();
  let output = '';
  while (!output.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`second process ended before printing "${marker}": ${output}`);
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();
}
