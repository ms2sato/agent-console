import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findDigestInTranscripts } from '../check-mcp-pause-resume.js';

const CWD = '/work/wt-c';
const HEADER = '[internal:paused-digest] timestamp=t count=1 path=/data/deferred/2026.md summary=\'1 notifications\'';

describe('findDigestInTranscripts', () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(path.join(os.tmpdir(), 'digest-transcript-'));
  });
  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  function transcript(...entries: object[]): void {
    const dir = path.join(configDir, 'projects', '-work-wt-c');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'conversation.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n{"half`);
  }
  const user = (content: string, cwd = CWD) => ({ type: 'user', cwd, message: { role: 'user', content } });

  it('reads the header and its path from a pasted user message', () => {
    transcript(user(`\n\n<pasted_content id="1">\n\n${HEADER}\nframing path=/other\n</pasted_content>`));
    expect(findDigestInTranscripts(configDir, CWD)).toEqual({ header: HEADER, readMorePath: '/data/deferred/2026.md' });
  });

  it('gives no path when the header has none', () => {
    const header = '[internal:paused-digest] timestamp=t count=1';
    transcript(user(`${header}\nframing path=/other`));
    expect(findDigestInTranscripts(configDir, CWD)).toStrictEqual({ header, readMorePath: undefined });
  });

  it('finds nothing when no agent wrote a transcript, as when the text was typed into a shell', () => {
    expect(findDigestInTranscripts(configDir, CWD)).toBeUndefined();
  });

  it('finds nothing without a digest, in another directory, or outside a user message', () => {
    transcript(
      user('hello'),
      user(HEADER, '/work/wt-p'),
      { type: 'assistant', cwd: CWD, message: { role: 'assistant', content: HEADER } },
    );
    expect(findDigestInTranscripts(configDir, CWD)).toBeUndefined();
  });
});
