/**
 * Real shell scripts over real transcript files; see `claude-home-fixtures.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { $ } from 'bun';
import * as path from 'node:path';
import {
  findStartedConversations,
  resolveConversationTip,
  type ResolveConversationTipInput,
} from '../claude-conversation-tip.js';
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

  function resolve(storedSessionId: string, overrides: Partial<ResolveConversationTipInput> = {}) {
    return resolveConversationTip({ storedSessionId, username: USER, configDir: homes.homeOf(USER), runAsUserImpl: homes.runAsUserImpl, ...overrides });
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

  describe('a live record id', () => {
    it('is carried as it is, whatever the stored id and its links say', async () => {
      await transcript('a');
      await transcript('b', derivedFromLine('b', 'a', 'clear'));
      await transcript('live');
      expect(await resolve('a', { liveSessionId: 'live' })).toEqual(found('live'));
    });

    it('is carried when only it has a transcript: a /clear before the first message', async () => {
      await transcript('live');
      const unexplainedCheck = { otherStoredIds: [], workerSpawnedAt: '2026-11-01T00:00:00.000Z', cwd: '/wt/feature' };
      expect(await resolve('never-written', { liveSessionId: 'live', unexplainedCheck })).toEqual(found('live'));
    });

    it('without a transcript is "no conversation" when nothing else happened since the worker started', async () => {
      await transcript('old');
      const unexplainedCheck = { otherStoredIds: [], workerSpawnedAt: '2026-12-02T00:00:00.000Z', cwd: '/wt/feature' };
      expect(await resolve('a', { liveSessionId: 'live', unexplainedCheck })).toEqual({ kind: 'no-conversation' });
    });

    it('without a transcript fails when the worker has a conversation that is not accounted for', async () => {
      await transcript('old');
      const unexplainedCheck = { otherStoredIds: [], workerSpawnedAt: '2026-11-01T00:00:00.000Z', cwd: '/wt/feature' };
      const result = await resolve('a', { liveSessionId: 'live', unexplainedCheck });
      expect(result).toMatchObject({ kind: 'failed', reason: expect.stringContaining('old is newer and unaccounted for') });
    });
  });

  // A `/clear` does not always leave a `derived-from` line.
  describe('a conversation started after the pause was requested', () => {
    const at = (day: string) => `2026-12-${day}T00:00:00.000Z`;
    const requested = Date.parse(at('05'));

    async function startedAt(id: string, timestamp: string, ...first: string[]) {
      await homes.write(USER, transcriptPathOf(id), [...first, transcriptLine(id, { timestamp })].join('\n') + '\n');
    }

    function check(storedId: string) {
      return resolve(storedId, {
        ignoreStartedAfter: requested,
        unexplainedCheck: { otherStoredIds: [], workerSpawnedAt: at('01'), cwd: '/wt/feature' },
      });
    }

    it('is no unexplained newer conversation', async () => {
      await startedAt('a', at('02'));
      await startedAt('hook', at('06'));
      expect(await check('a')).toEqual(found('a'));
    });

    it('is no successor along the /clear links', async () => {
      await startedAt('a', at('02'));
      await startedAt('hook', at('06'), derivedFromLine('hook', 'a', 'clear'));
      expect(await check('a')).toEqual(found('a'));
    });

    it('is followed along the /clear links when it started by the request', async () => {
      await startedAt('a', at('02'));
      await startedAt('cleared', at('05'), derivedFromLine('cleared', 'a', 'clear'));
      expect(await check('a')).toEqual(found('cleared'));
    });

    it('leaves one that started before it refused, though written to since', async () => {
      await startedAt('a', at('02'));
      await homes.write(
        USER,
        transcriptPathOf('other'),
        [transcriptLine('other', { timestamp: at('03') }), transcriptLine('other', { timestamp: at('06') })].join('\n') + '\n',
      );
      expect(await check('a')).toMatchObject({ kind: 'failed', reason: expect.stringContaining('conversation other is newer') });
    });
  });

  describe('a working directory reached through a symbolic link', () => {
    const SPAWNED = '2026-11-01T00:00:00.000Z';
    const LATER = '2026-12-02T00:00:00.000Z';

    /** A directory and a link to it, as a worktree path through a linked parent is. */
    async function linked() {
      const made = path.join(homes.root, 'tree');
      const link = path.join(homes.root, 'link');
      await $`mkdir -p ${made} && ln -s ${made} ${link}`.quiet();
      const physical = (await $`sh -c 'cd -- "$1" && pwd -P' sh ${made}`.text()).trim();
      return { link, physical };
    }

    /** A conversation the server does not know, filed under `dir`, saying it ran in `cwd`. */
    async function stray(dir: string, cwd: string) {
      await homes.write(USER, `projects/${dir}/stray.jsonl`, `${transcriptLine('stray', { cwd, timestamp: LATER })}\n`);
    }

    /** A worker whose stored id has no transcript: the search goes by the working directory. */
    function check(cwd: string, overrides: Partial<ResolveConversationTipInput> = {}) {
      return resolve('a', { unexplainedCheck: { otherStoredIds: [], workerSpawnedAt: SPAWNED, cwd }, ...overrides });
    }

    const refused = { kind: 'failed', reason: expect.stringContaining('conversation stray is newer') };

    it('finds a newer transcript that names only the physical directory', async () => {
      const { link, physical } = await linked();
      await stray('-elsewhere', physical);

      expect(await check(link)).toMatchObject(refused);
    });

    it("finds a newer transcript filed under the physical directory's name", async () => {
      const { link, physical } = await linked();
      await stray(physical.replace(/[^a-zA-Z0-9]/g, '-'), '/somewhere/else');

      expect(await check(link)).toMatchObject(refused);
    });

    it('counts a conversation started under the physical directory', async () => {
      const { link, physical } = await linked();
      await stray(physical.replace(/[^a-zA-Z0-9]/g, '-'), physical);

      const started = await findStartedConversations({
        username: USER,
        configDir: homes.homeOf(USER),
        projectDirNames: [],
        cwd: link,
        since: Date.parse(SPAWNED),
        until: Date.parse(LATER),
        explained: new Set(),
        runAsUserImpl: homes.runAsUserImpl,
      });

      expect(started).toEqual({ ok: true, ids: ['stray'] });
    });

    it('resolves the directory as the owner of the transcripts', async () => {
      const { link } = await linked();
      const asked: Array<string | null | undefined> = [];

      await check(link, {
        runAsUserImpl: (opts) => {
          if (opts.command.includes('pwd -P')) asked.push(opts.username);
          return homes.runAsUserImpl(opts);
        },
      });

      expect(asked).toEqual([USER]);
    });

    it('knows nothing, rather than of no conversation, when the directory cannot be resolved', async () => {
      expect(await check(path.join(homes.root, 'gone'))).toMatchObject({
        kind: 'failed',
        unreadable: true,
        reason: expect.stringContaining('the working directory could not be resolved'),
      });
    });
  });

  describe('an unexplained newer conversation', () => {
    const SPAWNED = '2026-11-01T00:00:00.000Z';
    const at = (day: string) => `2026-12-${day}T00:00:00.000Z`;

    async function writtenAt(id: string, day: string, ...first: string[]) {
      await homes.write(USER, transcriptPathOf(id), [...first, transcriptLine(id, { timestamp: at(day) })].join('\n') + '\n');
    }

    function check(storedId: string, otherStoredIds: string[] = [], workerSpawnedAt = SPAWNED) {
      return resolve(storedId, { unexplainedCheck: { otherStoredIds, workerSpawnedAt, cwd: '/wt/feature' } });
    }

    const moved = (id: string) => ({
      kind: 'failed',
      reason: expect.stringContaining(`may have moved and cannot be identified (conversation ${id} is newer`),
    });

    it('refuses the stored id', async () => {
      await writtenAt('a', '01');
      await writtenAt('cleared', '02');
      expect(await check('a')).toMatchObject(moved('cleared'));
    });

    it('refuses the tip of the /clear links too', async () => {
      await writtenAt('a', '01');
      await writtenAt('b', '02', derivedFromLine('b', 'a', 'clear'));
      await writtenAt('cleared', '03');
      expect(await check('a')).toMatchObject(moved('cleared'));
    });

    it('accepts transcripts that are older, another worker\'s, a child process\', or earlier in the chain', async () => {
      await writtenAt('older', '01');
      await writtenAt('a', '03');
      await writtenAt('b', '02', derivedFromLine('b', 'a', 'clear'));
      await writtenAt('other-worker', '05');
      await writtenAt('child', '05', derivedFromLine('child', 'b', 'subprocess'));
      expect(await check('a', ['other-worker'])).toEqual(found('b'));
    });

    it('counts a transcript whose time cannot be read as newer', async () => {
      await writtenAt('a', '01');
      await homes.write(USER, transcriptPathOf('undated'), '{"type":"summary"}\n');
      expect(await check('a')).toMatchObject(moved('undated'));
    });

    it('is "no conversation" for a never-spoken worker with nothing since it started', async () => {
      await writtenAt('before', '01');
      expect(await check('a', [], at('02'))).toEqual({ kind: 'no-conversation' });
    });

    it('refuses a never-spoken worker when a transcript appeared since it started', async () => {
      await writtenAt('cleared', '03');
      expect(await check('a', [], at('02'))).toMatchObject(moved('cleared'));
    });

    it('finds the worker\'s directory by the working directory its transcripts name', async () => {
      await homes.write(USER, 'projects/-renamed/x.jsonl', transcriptLine('x', { cwd: '/wt/feature' }) + '\n');
      await homes.write(USER, 'projects/-elsewhere/y.jsonl', transcriptLine('y', { cwd: '/somewhere/else' }) + '\n');
      expect(await check('a')).toMatchObject(moved('x'));
    });

    describe('known limit: another worker stores only the conversation it cleared into', () => {
      // This worker stores 'mine'. The other one had 'left', ran /clear (no link is written) and stores 'cleared'.
      beforeEach(async () => {
        await writtenAt('mine', '01');
        await writtenAt('left', '02');
        await writtenAt('cleared', '03');
      });

      it('refuses the silent worker without a record of its own', async () => {
        expect(await check('mine', ['cleared'])).toMatchObject(moved('left'));
      });

      it('accepts it once it wrote an entry after the left conversation', async () => {
        await writtenAt('mine', '04');
        expect(await check('mine', ['cleared'])).toEqual(found('mine'));
      });

      it('accepts it once its running CLI has a record', async () => {
        const unexplainedCheck = { otherStoredIds: ['cleared'], workerSpawnedAt: SPAWNED, cwd: '/wt/feature' };
        expect(await resolve('mine', { liveSessionId: 'mine', unexplainedCheck })).toEqual(found('mine'));
      });
    });

    it('is not looked for when the server tracks the id itself', async () => {
      await writtenAt('a', '01');
      await writtenAt('cleared', '02');
      expect(await resolve('a')).toEqual(found('a'));
    });
  });

  it('refuses a /clear successor whose id is not a valid id', async () => {
    await transcript('a');
    await transcript('not an id', derivedFromLine('not an id', 'a', 'clear'));

    expect(await resolve('a')).toMatchObject({ kind: 'failed', reason: expect.stringContaining('valid id') });
  });

  describe("an entry's time", () => {
    const check = { otherStoredIds: [], workerSpawnedAt: '2026-11-01T00:00:00.000Z', cwd: '/wt/feature' };
    const nested = (day: string) => ({ toolUseResult: { timestamp: `2026-12-${day}T00:00:00.000Z` } });

    async function lines(id: string, ...entries: string[]) {
      await homes.write(USER, transcriptPathOf(id), entries.join('\n') + '\n');
    }
    const entry = (id: string, day: string, extra: Record<string, unknown> = {}) =>
      transcriptLine(id, { timestamp: `2026-12-${day}T00:00:00.000Z`, ...extra });

    it('is the top-level one, not a later-written nested one', async () => {
      await lines('a', entry('a', '05'));
      // Newer by its own time; the nested time written after it is older than the stored conversation.
      await lines('other', entry('other', '09', nested('01')));

      expect(await resolve('a', { unexplainedCheck: check })).toMatchObject({ kind: 'failed' });
    });

    it('is not taken from inside an entry that is older', async () => {
      await lines('a', entry('a', '05'));
      await lines('other', entry('other', '02', nested('09')));

      expect(await resolve('a', { unexplainedCheck: check })).toEqual(found('a'));
    });

    it('is read from the entries before a line cut short', async () => {
      await lines('a', entry('a', '05'));
      await lines('other', entry('other', '02'), '{"timestamp":"2026-12-09T00:00:00.000Z","cut');

      expect(await resolve('a', { unexplainedCheck: check })).toEqual(found('a'));
    });

    it('that cannot be read makes the outcome unreadable, not a missing time', async () => {
      await lines('a', entry('a', '05'));
      const failingGrep: typeof homes.runAsUserImpl = (opts) =>
        homes.runAsUserImpl({
          ...opts,
          command: opts.command.includes('ac_time 0')
            ? `grep() { case "$*" in *timestamp*) return 2 ;; esac; command grep "$@"; }\n${opts.command}`
            : opts.command,
        });

      expect(await resolve('a', { unexplainedCheck: check, runAsUserImpl: failingGrep })).toMatchObject({
        kind: 'failed',
        unreadable: true,
      });
    });
  });

  it('is unreadable, not "no conversation", when the search for the cwd in a transcript fails', async () => {
    await homes.write(
      USER,
      'projects/-elsewhere/b.jsonl',
      transcriptLine('b', { cwd: '/wt/feature' }) + '\n',
    );
    // Status 2 is grep's "an error", as for a file that stops being readable.
    const failingGrep: typeof homes.runAsUserImpl = (opts) =>
      homes.runAsUserImpl({ ...opts, command: `grep() { [ "$1" != -q ] || return 2; command grep "$@"; }\n${opts.command}` });

    const result = await resolve('a', {
      runAsUserImpl: failingGrep,
      unexplainedCheck: { otherStoredIds: [], workerSpawnedAt: '2026-11-01T00:00:00.000Z', cwd: '/wt/feature' },
    });

    expect(result).toMatchObject({ kind: 'failed', unreadable: true });
  });
});
