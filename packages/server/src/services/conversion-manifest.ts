/**
 * Write-ahead record of what a conversion is about to create in the shared
 * account's Claude home, so that a later attempt can clear what a server that
 * stopped midway left behind. It lives in the server's own data directory,
 * apart from both accounts' homes. In production that directory is
 * group-writable and setgid, so this is not an access boundary against an
 * account of that group. One file per session, one JSON line per destination,
 * appended before the destination is created.
 *
 * It also records the process group of each side of each copy, so that a later
 * attempt can tell whether one may still be writing. A copy that only an
 * administrator can judge is marked by a file of its own beside the record,
 * which is the one thing the administrator removes.
 *
 * The record says what MAY exist. Whether a destination was actually installed
 * by the recorded copy is decided on the receiving side (see
 * `conversation-carry-over.ts`).
 */

import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as v from 'valibot';
import { getConfigDir } from '../lib/config.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('conversion-manifest');

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
/** The staging directory of one copy, directly in the Claude home. */
const STAGING_PATTERN = /^\.ac-carry-[A-Za-z0-9-]+$/;

/** Relative to the Claude home, and unable to leave it. */
function isContainedPath(value: string): boolean {
  return value.length > 0 && !path.isAbsolute(value) && !value.split('/').some((part) => part === '..' || part === '.' || part === '');
}

/** One copy: the staging directory it unpacks into, in the receiving account. */
const COPY_FIELDS = {
  sessionId: v.string(),
  attemptId: v.string(),
  /** The OS account whose Claude home the destination is in. */
  account: v.pipe(v.string(), v.minLength(1)),
  staging: v.pipe(v.string(), v.regex(STAGING_PATTERN)),
};

/** A copy has two processes: one archives, one extracts. */
const COPY_SIDE = v.picklist(['archive', 'extract']);

const ManifestEntrySchema = v.strictObject({
  ...COPY_FIELDS,
  /** The Claude config directory `path` and the staging directory are in. */
  home: v.pipe(v.string(), v.check((value) => path.isAbsolute(value))),
  path: v.pipe(v.string(), v.check(isContainedPath)),
});

/** The OS account that side of the copy runs as. */
const USER = v.pipe(v.string(), v.minLength(1));

const CopyRecordSchema = v.variant('kind', [
  /** Written before that side is started: until its group is recorded, nobody can tell what runs. */
  v.strictObject({ kind: v.literal('copy-spawning'), ...COPY_FIELDS, side: COPY_SIDE, user: USER }),
  v.strictObject({
    kind: v.literal('copy-started'),
    ...COPY_FIELDS,
    side: COPY_SIDE,
    user: USER,
    /** The process group that side runs in, as it reported it. */
    pgid: v.optional(v.number()),
  }),
  /** That side's process group is confirmed gone, or it was never started. */
  v.strictObject({ kind: v.literal('copy-ended'), ...COPY_FIELDS, side: COPY_SIDE }),
  /** The record cannot say whether that process runs: the marker file holds the question from here on. */
  v.strictObject({ kind: v.literal('copy-handed-over'), ...COPY_FIELDS, side: COPY_SIDE }),
]);

const ManifestLineSchema = v.union([ManifestEntrySchema, CopyRecordSchema]);

export type ManifestEntry = v.InferOutput<typeof ManifestEntrySchema>;
export type CopyRecord = v.InferOutput<typeof CopyRecordSchema>;
export type CopySide = v.InferOutput<typeof COPY_SIDE>;

export class ConversionManifestStore {
  constructor(private readonly directory?: string) {}

  /** Where the record of a session is, whether or not there is one. */
  pathOf(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
    return path.join(this.directory ?? path.join(getConfigDir(), 'conversion-manifests'), `${sessionId}.jsonl`);
  }

  /** The file whose existence means that an administrator has to confirm no copy is running. */
  stopMarkerPathOf(sessionId: string): string {
    return this.pathOf(sessionId).replace(/\.jsonl$/, '.stop-unconfirmed');
  }

  /** The content only helps the administrator find the processes; nothing reads it. */
  async markStopUnconfirmed(sessionId: string, pgids: number[]): Promise<void> {
    const file = this.stopMarkerPathOf(sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({ pgids })}\n`, { mode: 0o600 });
  }

  async isStopUnconfirmed(sessionId: string): Promise<boolean> {
    try {
      await stat(this.stopMarkerPathOf(sessionId));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  /** Returns only once the entries are written; a failure must stop the copy. */
  async append(entries: Array<ManifestEntry | CopyRecord>): Promise<void> {
    if (entries.length === 0) return;
    const file = this.pathOf(entries[0].sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    // A line cut short by a stop must stay a line of its own, or it takes the next entry with it.
    const before = await this.readText(file);
    const separator = before === '' || before.endsWith('\n') ? '' : '\n';
    await appendFile(file, separator + entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 });
  }

  /** The destinations listed; empty when the session has no record. */
  async read(sessionId: string): Promise<ManifestEntry[]> {
    return (await this.lines(sessionId)).filter((line) => 'path' in line);
  }

  /** What is recorded about the processes of the copies. */
  async readCopyRecords(sessionId: string): Promise<CopyRecord[]> {
    return (await this.lines(sessionId)).filter((line) => 'kind' in line);
  }

  /** A line cut short by a stop is skipped. */
  private async lines(sessionId: string): Promise<Array<ManifestEntry | CopyRecord>> {
    const text = await this.readText(this.pathOf(sessionId));
    const entries: Array<ManifestEntry | CopyRecord> = [];
    for (const line of text.split('\n')) {
      if (line === '') continue;
      let value: unknown = null;
      try {
        value = JSON.parse(line);
      } catch {
        // Reported below.
      }
      const parsed = v.safeParse(ManifestLineSchema, value);
      if (parsed.success && parsed.output.sessionId === sessionId) entries.push(parsed.output);
      else logger.warn({ sessionId }, 'Skipping an unreadable line of a conversion manifest');
    }
    return entries;
  }

  private async readText(file: string): Promise<string> {
    try {
      return await readFile(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    }
  }

  /** Removes the record; the marker file is the administrator's to remove. */
  async delete(sessionId: string): Promise<void> {
    await rm(this.pathOf(sessionId), { force: true });
  }
}
