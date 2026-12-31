import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openSmokeDatabase } from '../smoke-database.js';

const HOLD_MS = 400;

/**
 * Holds an exclusive lock from another process until its stdin closes, then keeps
 * it for HOLD_MS more and commits one row.
 */
const HOLDER = `
  const { Database } = require('bun:sqlite');
  const db = new Database(process.argv[1]);
  db.run('BEGIN EXCLUSIVE');
  db.run('INSERT INTO t VALUES (1)');
  console.log('locked');
  Bun.stdin.text().then(() => {
    Bun.sleepSync(${HOLD_MS});
    db.run('COMMIT');
  });
`;

/** `release` lets the holder go on; the lock stays until it is called. */
async function whileLocked(read: (dbPath: string, release: () => void) => void): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smoke-database-'));
  try {
    const dbPath = path.join(dir, 'data.db');
    const setup = new Database(dbPath);
    setup.run('CREATE TABLE t (n INTEGER)');
    setup.close();
    const holder = Bun.spawn([process.execPath, '-e', HOLDER, dbPath], { stdin: 'pipe', stdout: 'pipe' });
    const release = (): void => void holder.stdin.end();
    try {
      const { value } = await holder.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain('locked');
      read(dbPath, release);
    } finally {
      release();
      await holder.exited;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const count = (db: Database): number => db.query<{ n: number }, []>('SELECT count(*) AS n FROM t').get()!.n;

describe('openSmokeDatabase', () => {
  it('control: a plain read-only open fails while the lock is held', async () => {
    await whileLocked((dbPath) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        expect(() => count(db)).toThrow('database is locked');
      } finally {
        db.close();
      }
    });
  });

  for (const mode of ['read', 'write'] as const) {
    it(`waits for the lock and sees what was committed (${mode})`, async () => {
      await whileLocked((dbPath, release) => {
        const db = openSmokeDatabase(dbPath, mode);
        release();
        try {
          expect(count(db)).toBe(1);
        } finally {
          db.close();
        }
      });
    });
  }
});
