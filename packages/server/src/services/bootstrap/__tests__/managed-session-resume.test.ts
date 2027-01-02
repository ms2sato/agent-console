/**
 * The resume of a declared session the server paused, over the real keeper (its records, queue and
 * limits) and a world of session rows. Spec: docs/design/bootstrap-config.md, "A session the server
 * paused".
 */
import { describe, expect, it } from 'bun:test';
import {
  ServerStoppingError,
  SessionBusyError,
  SessionDeletingError,
  SessionFolderUnavailableError,
  SessionPausingError,
  SessionStartFailedError,
} from '../../../lib/errors.js';
import type { FolderCheck } from '../../../lib/folder-check.js';
import type { PersistedSession } from '../../../repositories/persisted-types.js';
import { buildPersistedQuickSession } from '../../../__tests__/utils/build-test-data.js';
import { ManagedSessionKeeper, type KeeperTrouble } from '../managed-session-keeper.js';
import { ManagedSessionResume } from '../managed-session-resume.js';

const STABLE_MS = 10 * 60_000;
const PAUSED_AT = '2027-01-01T00:00:00.000Z';

type Line = { level: 'info' | 'warn'; fields: Record<string, unknown> };

function harness(over: Partial<PersistedSession> = { pausedAt: PAUSED_AT, pausedOrigin: 'server' }) {
  const row = { ...buildPersistedQuickSession({ id: 's1', locationPath: '/folders/s1' }), ...over } as PersistedSession;
  const world = {
    rows: new Map<string, PersistedSession>([['s1', row]]),
    loaded: new Set<string>(),
    /** Sessions another operation holds. */
    held: new Set<string>(),
    folder: { outcome: 'ok' } as FolderCheck,
    /** What the next resumes do; by default they bring the session into memory. */
    resume: async (id: string): Promise<object | null> => {
      world.loaded.add(id);
      return {};
    },
    markFails: false,
    now: Date.parse(PAUSED_AT),
  };
  const resumes: string[] = [];
  const marks: string[] = [];
  const troubles: KeeperTrouble[] = [];
  const lines: Line[] = [];
  const record = (level: Line['level']) => (fields: unknown) => void lines.push({ level, fields: fields as Line['fields'] });

  const keeper = new ManagedSessionKeeper([{ key: 'watch', sessionId: 's1' }], {
    sessions: {
      managedStartState: () => 'startable',
      restoreWorker: async () => ({ success: true }) as never,
      sessionExists: async () => true,
    },
    notices: {} as never,
  });
  keeper.onTrouble((trouble) => void troubles.push(trouble));

  const resume = new ManagedSessionResume({
    keeper,
    sessions: {
      isLoaded: (id) => world.loaded.has(id),
      mayTouch: (id) => !world.held.has(id) && !world.loaded.has(id),
      findRow: async (id) => world.rows.get(id) ?? null,
      markPausedByServer: async (id) => {
        marks.push(id);
        if (world.markFails) throw new Error('database is busy');
        world.rows.set(id, { ...world.rows.get(id)!, pausedAt: PAUSED_AT, pausedOrigin: 'server' });
        return true;
      },
      resume: (id) => {
        resumes.push(id);
        return world.resume(id);
      },
    },
    // The lost-folder repair has its own tests; here it always lets the resume take its turn.
    folder: {
      survey: async () => ({ allAway: false }),
      look: async () => 'resume',
      running: async () => {},
      runsResumeCommand: () => false,
    },
    checkFolder: async () => world.folder,
    now: () => new Date(world.now),
    logger: { info: record('info'), warn: record('warn') },
  });

  /** One periodic look, and the work it queued. */
  const look = async () => {
    resume.requestRun();
    let idle!: () => void;
    const drained = new Promise<void>((resolve) => { idle = resolve; });
    // The keeper's queue runs one task at a time, so a task added last ends last.
    keeper.enqueueRecreation(async () => idle());
    await drained;
  };

  const events = (name: string) => lines.filter((line) => line.fields.event === name).map((line) => line.fields);
  return { world, keeper, resume, look, resumes, marks, troubles, events };
}

describe('ManagedSessionResume', () => {
  it('resumes a session the server paused whose folder is there, once, and logs it', async () => {
    const h = harness();

    await h.look();
    await h.look();

    expect(h.resumes).toEqual(['s1']);
    expect(h.events('managed_session_resumed')).toEqual([
      { event: 'managed_session_resumed', key: 'watch', sessionId: 's1', attempt: 1 },
    ]);
  });

  for (const origin of ['user', 'agent', undefined] as const) {
    it(`never resumes a pause of origin ${origin ?? 'unknown'}`, async () => {
      const h = harness({ pausedAt: PAUSED_AT, pausedOrigin: origin });

      await h.look();

      expect(h.resumes).toEqual([]);
      expect(h.marks).toEqual([]);
    });
  }

  for (const folder of [{ outcome: 'missing' }, { outcome: 'unknown', code: 'EIO' }] as FolderCheck[]) {
    it(`waits while the folder is ${folder.outcome}, without counting, and resumes when it is back`, async () => {
      const h = harness();
      h.world.folder = folder;

      for (let i = 0; i < 5; i += 1) await h.look();
      expect(h.resumes).toEqual([]);
      expect(h.troubles).toEqual([]);

      h.world.folder = { outcome: 'ok' };
      await h.look();
      expect(h.events('managed_session_resumed')).toMatchObject([{ attempt: 1 }]);
    });
  }

  const fails = (error: Error) => async (): Promise<never> => {
    throw error;
  };

  it('gives up after three failed resumes in a row, and tells it once', async () => {
    const h = harness();
    h.world.resume = fails(new SessionStartFailedError());

    for (let i = 0; i < 6; i += 1) await h.look();

    expect(h.resumes).toHaveLength(3);
    expect(h.events('managed_session_resume_gave_up')).toEqual([
      { event: 'managed_session_resume_gave_up', key: 'watch', sessionId: 's1', attempts: 3 },
    ]);
    expect(h.troubles).toEqual([{ kind: 'session-not-resumed', key: 'watch', sessionId: 's1' }]);
  });

  for (const error of [
    new SessionBusyError(),
    new SessionPausingError('s1'),
    new SessionDeletingError('s1'),
    new SessionFolderUnavailableError('missing'),
    new ServerStoppingError(),
  ]) {
    it(`does not count a resume refused with ${error.constructor.name}`, async () => {
      const h = harness();
      h.world.resume = fails(error);

      for (let i = 0; i < 4; i += 1) await h.look();

      expect(h.resumes).toHaveLength(4);
      expect(h.troubles).toEqual([]);
    });
  }

  it('does not count a resume that did nothing', async () => {
    const h = harness();
    h.world.resume = async () => null;

    for (let i = 0; i < 4; i += 1) await h.look();

    expect(h.resumes).toHaveLength(4);
    expect(h.troubles).toEqual([]);
    expect(h.events('managed_session_resumed')).toEqual([]);
  });

  it('a resume that held for ten minutes ends the series; a shorter one does not', async () => {
    for (const [heldFor, attempts] of [
      [STABLE_MS, 3],
      [STABLE_MS - 1, 1],
    ] as const) {
      const h = harness();
      h.world.resume = fails(new SessionStartFailedError());
      await h.look();
      await h.look();
      h.world.resume = async (id) => {
        h.world.loaded.add(id);
        return {};
      };
      await h.look();

      h.world.now += heldFor;
      await h.look();
      h.world.loaded.clear();
      h.world.resume = fails(new SessionStartFailedError());
      h.resumes.length = 0;
      for (let i = 0; i < 5; i += 1) await h.look();

      expect(h.resumes).toHaveLength(attempts);
    }
  });

  it('marks a declared row with no pause time as the server\'s, then resumes it when the folder is back', async () => {
    const h = harness({});
    h.world.folder = { outcome: 'missing' };

    await h.look();
    expect(h.marks).toEqual(['s1']);
    expect(h.world.rows.get('s1')).toMatchObject({ pausedAt: PAUSED_AT, pausedOrigin: 'server' });
    expect(h.resumes).toEqual([]);

    h.world.folder = { outcome: 'ok' };
    await h.look();
    expect(h.resumes).toEqual(['s1']);
  });

  it('leaves the row of a session no entry declares', async () => {
    const h = harness();
    h.world.rows.set('hand-made', buildPersistedQuickSession({ id: 'hand-made' }));

    await h.look();

    expect(h.marks).toEqual([]);
    expect(h.resumes).toEqual(['s1']);
  });

  it('leaves a session another operation holds, and handles it after', async () => {
    const h = harness({});
    h.world.held.add('s1');

    await h.look();
    expect(h.marks).toEqual([]);

    h.world.held.clear();
    await h.look();
    expect(h.marks).toEqual(['s1']);
  });

  it('a mark that cannot be written is tried again and counts as no resume', async () => {
    const h = harness({});
    h.world.markFails = true;
    for (let i = 0; i < 4; i += 1) await h.look();
    expect(h.marks).toHaveLength(4);
    expect(h.troubles).toEqual([]);

    h.world.markFails = false;
    h.world.resume = fails(new SessionStartFailedError());
    for (let i = 0; i < 6; i += 1) await h.look();

    expect(h.resumes).toHaveLength(3);
  });
});
