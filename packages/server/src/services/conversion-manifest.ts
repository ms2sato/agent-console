/**
 * Write-ahead record of what a conversion is about to create in the shared
 * account's Claude home, so that a later attempt can clear what a server that
 * stopped midway left behind. It lives in the server's own data directory,
 * which neither account can write. One file per session, one JSON line per
 * destination, appended before the destination is created.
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

const ManifestEntrySchema = v.strictObject({
  sessionId: v.string(),
  attemptId: v.string(),
  /** The OS account whose Claude home the destination is in. */
  account: v.pipe(v.string(), v.minLength(1)),
  staging: v.pipe(v.string(), v.regex(STAGING_PATTERN)),
  path: v.pipe(v.string(), v.check(isContainedPath)),
  /** A process writing this copy could not be confirmed to have ended: nothing of it may be removed. */
  stopUnconfirmed: v.optional(v.literal(true)),
});

export type ManifestEntry = v.InferOutput<typeof ManifestEntrySchema>;

export class ConversionManifestStore {
  constructor(private readonly directory?: string) {}

  private fileOf(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
    return path.join(this.directory ?? path.join(getConfigDir(), 'conversion-manifests'), `${sessionId}.jsonl`);
  }

  /** Returns only once the entries are written; a failure must stop the copy. */
  async append(entries: ManifestEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const file = this.fileOf(entries[0].sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    // A line cut short by a stop must stay a line of its own, or it takes the next entry with it.
    const before = await this.readText(file);
    const separator = before === '' || before.endsWith('\n') ? '' : '\n';
    await appendFile(file, separator + entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 });
  }

  /** Empty when the session has no record. A line cut short by a stop is skipped. */
  async read(sessionId: string): Promise<ManifestEntry[]> {
    const text = await this.readText(this.fileOf(sessionId));
    const entries: ManifestEntry[] = [];
    for (const line of text.split('\n')) {
      if (line === '') continue;
      let value: unknown = null;
      try {
        value = JSON.parse(line);
      } catch {
        // Reported below.
      }
      const parsed = v.safeParse(ManifestEntrySchema, value);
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
    await rm(this.fileOf(sessionId), { force: true });
  }
}
