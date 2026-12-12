/**
 * Real shell scripts over real transcript files; see `claude-home-fixtures.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { $ } from 'bun';
import * as path from 'node:path';
import { isClearLinkingVersion, resolveConversationTip } from '../claude-conversation-tip.js';
import {
  createClaudeHomes,
  derivedFromLine,
  transcriptLine,
  transcriptPathOf,
  PROJECT_DIR,
  type ClaudeHomes,
} from '../../__tests__/utils/claude-home-fixtures.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const USER = 'alice';

describe('resolveConversationTip', () => {
  let homes: ClaudeHomes;

  beforeEach(async () => {
    await assertRealFs('claude-conversation-tip');
    homes = createClaudeHomes();
  });

  afterEach(async () => {
    await homes.cleanup();
  });

  async function transcript(id: string, ...lines: string[]) {
    await homes.write(USER, transcriptPathOf(id), [...lines, transcriptLine(id)].join('\n') + '\n');
  }

  function resolve(storedSessionId: string, requireClearLinkingVersion = true) {
    return resolveConversationTip({
      storedSessionId,
      username: USER,
      requireClearLinkingVersion,
      runAsUserImpl: homes.runAsUserImpl,
    });
  }

  function found(sessionId: string) {
    return { kind: 'found' as const, projectDirName: PROJECT_DIR, sessionId };
  }

  async function expectFailure(storedId: string, reason: RegExp) {
    const result = await resolve(storedId);
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.reason).toMatch(reason);
  }

  it('is the stored id when nothing was derived from it', async () => {
    await transcript('a');
    expect(await resolve('a')).toEqual(found('a'));
  });

  it('follows /clear links forward to the newest conversation', async () => {
    await transcript('a');
    await transcript('b', derivedFromLine('b', 'a', 'clear'));
    await transcript('c', derivedFromLine('c', 'b', 'clear'));
    expect(await resolve('a')).toEqual(found('c'));
  });

  it('finds a derived-from line that sits deep in a transcript', async () => {
    await transcript('a');
    await transcript('b', ...Array.from({ length: 500 }, () => transcriptLine('b')), derivedFromLine('b', 'a', 'clear'));
    expect(await resolve('a')).toEqual(found('b'));
  });

  it('ignores self-references (compact, resume) and child processes, also when counting branches', async () => {
    await transcript('a', derivedFromLine('a', 'a', 'compact'), derivedFromLine('a', 'a', 'resume'));
    await transcript('sub-1', derivedFromLine('sub-1', 'a', 'subprocess'));
    await transcript('sub-2', derivedFromLine('sub-2', 'a', 'subprocess'));
    await transcript('b', derivedFromLine('b', 'a', 'clear'));
    expect(await resolve('a')).toEqual(found('b'));
  });

  it('ignores the text of a derived-from line nested inside an ordinary line', async () => {
    await transcript('a');
    await transcript('b', transcriptLine('b', { toolUseResult: { type: 'derived-from', sessionId: 'b' } }));
    expect(await resolve('a')).toEqual(found('a'));
  });

  it('fails when the id is derived in a way that is not understood', async () => {
    await transcript('a');
    await transcript('b', derivedFromLine('b', 'a', 'fork'));
    await expectFailure('a', /not understood \(via "fork"\)/);
  });

  it('fails when a conversation further along the chain is derived in an unknown way', async () => {
    await transcript('a');
    await transcript('b', derivedFromLine('b', 'a', 'clear'));
    await transcript('c', derivedFromLine('c', 'b', 'rewind'));
    await expectFailure('a', /not understood/);
  });

  it('fails when a conversation was cleared into two successors', async () => {
    await transcript('a');
    await transcript('b', derivedFromLine('b', 'a', 'clear'));
    await transcript('c', derivedFromLine('c', 'a', 'clear'));
    await expectFailure('a', /more than one successor/);
  });

  it('fails on a cycle', async () => {
    await transcript('a', derivedFromLine('a', 'b', 'clear'));
    await transcript('b', derivedFromLine('b', 'a', 'clear'));
    await expectFailure('a', /cycle/);
  });

  it('fails on a malformed derived-from line, also in an unrelated sibling', async () => {
    await transcript('a');
    await transcript('x', '{"type":"derived-from","sessionId":"x","sessions":"nope"}');
    await expectFailure('a', /malformed/);
  });

  it('fails when a sibling transcript cannot be read', async () => {
    await transcript('a');
    await transcript('x');
    await $`chmod 000 ${path.join(homes.homeOf(USER), transcriptPathOf('x'))}`.quiet();
    await expectFailure('a', /neighbouring transcripts could not be read/);
  });

  it('fails when two project directories hold a transcript of the id', async () => {
    await transcript('a');
    await homes.write(USER, 'projects/-elsewhere/a.jsonl', transcriptLine('a'));
    await expectFailure('a', /more than one transcript file/);
  });

  it('fails when the lookup itself cannot be done', async () => {
    await transcript('a');
    await $`chmod 000 ${path.join(homes.homeOf(USER), 'projects')}`.quiet();
    await expectFailure('a', /could not be looked up/);
  });

  it('refuses an id that is not a plain id', async () => {
    await expectFailure("a'; rm -rf x", /not a valid id/);
  });

  it('is "no conversation" only when the transcript is absent AND no /clear names the id', async () => {
    // Positive control for the scan: there are other transcripts, with links of their own.
    await transcript('other');
    await transcript('child', derivedFromLine('child', 'gone', 'subprocess'));
    expect(await resolve('gone')).toEqual({ kind: 'no-conversation' });
  });

  it('is "no conversation" when the account has no transcripts at all', async () => {
    expect(await resolve('gone')).toEqual({ kind: 'no-conversation' });
  });

  it('follows the chain when the stored transcript is absent but a /clear names it', async () => {
    await transcript('b', derivedFromLine('b', 'gone', 'clear'));
    await transcript('c', derivedFromLine('c', 'b', 'clear'));
    expect(await resolve('gone')).toEqual(found('c'));
  });

  it('fails, rather than "no conversation", when the absent id is named in an unknown way', async () => {
    await transcript('b', derivedFromLine('b', 'gone', 'fork'));
    await expectFailure('gone', /not understood/);
  });

  describe('Claude Code version gate', () => {
    async function writtenBy(version: unknown) {
      await homes.write(USER, transcriptPathOf('a'), transcriptLine('a', { version }) + '\n');
    }

    it('refuses a conversation written by a version that does not link a /clear', async () => {
      await writtenBy('2.1.238');
      await expectFailure('a', /written by Claude Code 2\.1\.238; 2\.1\.332 or newer/);
    });

    it('refuses a conversation with no readable version', async () => {
      await writtenBy(undefined);
      await expectFailure('a', /unknown version/);
    });

    it('takes the latest version of the transcript', async () => {
      await homes.write(
        USER,
        transcriptPathOf('a'),
        [transcriptLine('a', { version: '2.1.238' }), transcriptLine('a', { version: '2.1.346' })].join('\n') + '\n',
      );
      expect(await resolve('a')).toEqual(found('a'));
    });

    it('takes the version of the tip, not of an older conversation', async () => {
      await transcript('a');
      await homes.write(
        USER,
        transcriptPathOf('b'),
        [derivedFromLine('b', 'a', 'clear'), transcriptLine('b', { version: '2.1.100' })].join('\n') + '\n',
      );
      await expectFailure('a', /2\.1\.100/);
    });

    it('is not applied when the caller does not ask for it', async () => {
      await writtenBy('2.1.238');
      expect(await resolve('a', false)).toEqual(found('a'));
    });

    it('compares versions numerically', () => {
      expect(isClearLinkingVersion('2.1.332')).toBe(true);
      expect(isClearLinkingVersion('2.1.1000')).toBe(true);
      expect(isClearLinkingVersion('2.10.0')).toBe(true);
      expect(isClearLinkingVersion('10.0.0')).toBe(true);
      expect(isClearLinkingVersion('2.1.40')).toBe(false);
      expect(isClearLinkingVersion('2.0.999')).toBe(false);
      expect(isClearLinkingVersion('garbage')).toBe(false);
    });
  });
});
