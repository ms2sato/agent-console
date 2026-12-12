/**
 * The write-ahead record of a conversion. What is done with it is covered in
 * `conversation-carry-over.test.ts`.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { appendFile, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConversionManifestStore, type ManifestEntry } from '../conversion-manifest.js';

const directory = path.join(os.tmpdir(), `agent-console-manifests-${crypto.randomUUID()}`);
const store = new ConversionManifestStore(directory);

function entry(overrides: Partial<ManifestEntry> = {}): ManifestEntry {
  return {
    sessionId: 'session-1',
    attemptId: 'attempt-1',
    account: 'shared',
    staging: '.ac-carry-attempt-1-0',
    home: '/home/shared/.claude',
    path: 'projects/-wt/id.jsonl',
    ...overrides,
  };
}

describe('ConversionManifestStore', () => {
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('keeps what was appended, per session, until it is deleted', async () => {
    await store.append([entry()]);
    await store.append([entry({ path: 'file-history/id' })]);
    await store.append([entry({ sessionId: 'session-2' })]);

    expect((await store.read('session-1')).map((e) => e.path)).toEqual(['projects/-wt/id.jsonl', 'file-history/id']);

    await store.delete('session-1');

    expect(await store.read('session-1')).toEqual([]);
    expect(await store.read('session-2')).toHaveLength(1);
  });

  it('writes nothing for an empty list, and deleting nothing is not an error', async () => {
    await store.append([]);
    // The same `fs` the store writes through, whichever that is in this process.
    expect(await stat(store.pathOf('session-1')).then(() => true, () => false)).toBe(false);
    await store.delete('session-1');

    expect(await store.read('session-1')).toEqual([]);
  });

  it('does not lose the next entries to a line a stop cut short', async () => {
    await store.append([entry()]);
    await appendFile(path.join(directory, 'session-1.jsonl'), '{"sessionId":"session-1","att');

    await store.append([entry({ path: 'file-history/id' })]);

    expect((await store.read('session-1')).map((e) => e.path)).toEqual(['projects/-wt/id.jsonl', 'file-history/id']);
  });

  // What it lists gets removed: nothing may be taken from a line that is not exactly an entry.
  it('skips a line that is cut short, is for another session, or names a path that leaves the home', async () => {
    await store.append([entry()]);
    const file = path.join(directory, 'session-1.jsonl');
    const bad = [
      entry({ path: '../outside' }),
      entry({ path: '/etc/passwd' }),
      entry({ path: 'projects/./x' }),
      entry({ staging: '.ac-carry-../x' }),
      entry({ staging: 'projects' }),
      entry({ sessionId: 'session-2' }),
    ];
    await appendFile(file, `${bad.map((e) => JSON.stringify(e)).join('\n')}\n{"sessionId":"sess`);

    expect(await store.read('session-1')).toEqual([entry()]);
  });

  it('refuses a session id that is not a file name', async () => {
    await expect(store.read('../x')).rejects.toThrow('not a session id');
  });
});
