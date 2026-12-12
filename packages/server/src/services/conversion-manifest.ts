/**
 * Write-ahead record of what a conversion is about to create in the shared
 * account's Claude home, so that a later attempt can clear what a server that
 * stopped midway left behind. It lives in the server's own data directory,
 * which neither account can write. One file per session, one JSON line per
 * destination, appended before the destination is created.
 *
 * It also records the processes of each copy, so that a later attempt can tell
 * whether one may still be writing.
 *
 * The record says what MAY exist. Whether a destination was actually installed
 * by the recorded copy is decided on the receiving side (see
 * `conversation-carry-over.ts`).
 */

import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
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
  path: v.pipe(v.string(), v.check(isContainedPath)),
});

const CopyRecordSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('copy-started'),
    ...COPY_FIELDS,
    side: COPY_SIDE,
    pid: v.optional(v.number()),
    /** Field 22 of the process's `/proc/<pid>/stat`, which tells it from a later one with the same id. */
    startTime: v.optional(v.string()),
  }),
  /** That process is known to have ended. */
  v.strictObject({ kind: v.literal('copy-ended'), ...COPY_FIELDS, side: COPY_SIDE }),
  /** The server killed the copy and could not confirm it: only an administrator can clear this. */
  v.strictObject({ kind: v.literal('stop-unconfirmed'), ...COPY_FIELDS }),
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

  async delete(sessionId: string): Promise<void> {
    await rm(this.pathOf(sessionId), { force: true });
  }
}
