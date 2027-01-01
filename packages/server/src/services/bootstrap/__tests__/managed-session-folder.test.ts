/**
 * The repair of a lost folder, over the real keeper (its records and queue), the real resume half it
 * shares a turn with, and a world of session rows and folders. Time is the injected clock.
 * Spec: docs/design/bootstrap-config.md, "A lost folder".
 */
import { describe, expect, it } from 'bun:test';
import * as path from 'node:path';
import type { FolderCheck } from '../../../lib/folder-check.js';
import type { PersistedWorktreeSession } from '../../../repositories/persisted-types.js';
import { buildPersistedWorktreeSession } from '../../../__tests__/utils/build-test-data.js';
import type { RecreateWorktreeResult } from '../../worktree-service.js';
import {
  ManagedSessionKeeper,
  type KeeperTrouble,
  type ManagedFolderState,
  type WorktreeObstacle,
} from '../managed-session-keeper.js';
import { ManagedSessionFolder } from '../managed-session-folder.js';
import { ManagedSessionResume } from '../managed-session-resume.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2027-01-01T00:00:00.000Z');
const REPO = '/repos/app';
const folderOf = (id: string) => `/worktrees/${id}`;

function harness(ids: string[] = ['s1']) {
  const world = {
    rows: new Map<string, PersistedWorktreeSession>(
      ids.map((id) => [
        id,
        buildPersistedWorktreeSession({ id, locationPath: folderOf(id), worktreeId: `branch-${id}` }),
      ]),
    ),
    loaded: new Set(ids),
    /** Paths that do not answer `ok`. */
    folders: new Map<string, FolderCheck['outcome']>(),
    /** Sessions another operation holds. */
    busy: new Set<string>(),
    /** The state answers of the next calls, before the world's own. */
    states: [] as ManagedFolderState[],
    obstacle: null as WorktreeObstacle | null,
    gitFails: false,
    /** Whose pause the repair's own becomes, by someone joining it. */
    joinedBy: 'server' as 'server' | 'user',
    unregistered: false,
    added: 'created' as RecreateWorktreeResult['outcome'],
    setUpOk: true,
    /** What the set-up waits for before it answers. */
    setUpGate: Promise.resolve(),
    resumeFails: false,
    now: START,
  };
  const calls: string[] = [];
  const troubles: KeeperTrouble[] = [];
  const lines: Array<Record<string, unknown>> = [];
  const record = (fields: unknown) => void lines.push(fields as Record<string, unknown>);

  const keeper = new ManagedSessionKeeper(
    ids.map((id) => ({ key: `k-${id}`, sessionId: id })),
    {
      sessions: {
        managedStartState: () => 'startable',
        restoreWorker: async () => ({ success: true }) as never,
        sessionExists: async () => true,
      },
      notices: {} as never,
    },
  );
  keeper.onTrouble((trouble) => void troubles.push(trouble));

  const patch = (id: string, over: Partial<PersistedWorktreeSession>) =>
    world.rows.set(id, { ...world.rows.get(id)!, ...over });
  let pauses = 0;

  const folder = new ManagedSessionFolder({
    keeper,
    sessions: {
      findRow: async (id) => world.rows.get(id) ?? null,
      folderState: (id) => {
        const next = world.states.shift();
        if (next !== undefined) return next;
        if (world.busy.has(id)) return 'not-now';
        return world.loaded.has(id) ? 'running' : 'stopped';
      },
      pause: async (id) => {
        calls.push(`pause ${id}`);
        world.loaded.delete(id);
        patch(id, { pausedAt: new Date(world.now + (pauses += 1)).toISOString(), pausedOrigin: world.joinedBy });
        return true;
      },
      hold: (id) => {
        calls.push(`hold ${id}`);
        return () => void calls.push(`release ${id}`);
      },
      spawnUsername: async () => 'owner',
    },
    repository: () => (world.unregistered ? undefined : { path: REPO, setupCommand: 'setup' }),
    worktrees: {
      findObstacle: async () => {
        if (world.gitFails) throw new TypeError('git cannot be run');
        return world.obstacle;
      },
      recreate: async ({ worktreePath, branch, username }) => {
        calls.push(`add ${worktreePath} ${branch} ${username}`);
        if (world.added === 'created') world.folders.delete(worktreePath);
        return { outcome: world.added } as RecreateWorktreeResult;
      },
      setUp: async (_folder, command) => {
        calls.push(`set-up ${command}`);
        await world.setUpGate;
        return world.setUpOk;
      },
    },
    notice: async (key, id, setUpFailed) => void calls.push(`notice ${key} ${id} ${setUpFailed}`),
    checkFolder: async (target) => ({ outcome: world.folders.get(target) ?? 'ok' }) as FolderCheck,
    now: () => new Date(world.now),
    logger: { info: record, warn: record, debug: record },
  });

  const resume = new ManagedSessionResume({
    keeper,
    sessions: {
      isLoaded: (id) => world.loaded.has(id),
      mayTouch: (id) => !world.busy.has(id) && !world.loaded.has(id),
      findRow: async (id) => world.rows.get(id) ?? null,
      markPausedByServer: async (id) => {
        calls.push(`mark ${id}`);
        patch(id, { pausedAt: new Date(world.now).toISOString(), pausedOrigin: 'server' });
        return true;
      },
      resume: async (id, runResumeCommand) => {
        calls.push(`resume ${id} command=${runResumeCommand}`);
        if (world.resumeFails) throw new Error('no start');
        world.loaded.add(id);
        patch(id, { pausedAt: undefined, pausedOrigin: undefined });
        return {};
      },
    },
    folder,
    checkFolder: async (target) => ({ outcome: world.folders.get(target) ?? 'ok' }) as FolderCheck,
    now: () => new Date(world.now),
    logger: { info: record, warn: record },
  });

  /** One periodic check `after` the last one, and the work it queued. */
  const look = async (after = MINUTE) => {
    world.now += after;
    resume.requestRun();
    let idle!: () => void;
    const drained = new Promise<void>((resolve) => { idle = resolve; });
    keeper.enqueueRecreation(async () => idle());
    await drained;
  };
  /** Two looks 60 s apart: the folder is taken as lost by the second. */
  const lookTwice = async () => {
    await look();
    await look();
  };
  const lose = (id = 's1') => world.folders.set(folderOf(id), 'missing');
  const events = (name: string) => lines.filter((line) => line.event === name);
  const done = (prefix: string) => calls.filter((call) => call.startsWith(prefix));
  /** Whether the keeper's records still hold their sessions. */
  const hold = (held: boolean) => {
    for (const kept of keeper.records()) Object.assign(kept, { gone: !held });
  };
  /** Another session takes the first entry's place, between two checks. */
  const replace = (id: string) => {
    for (const kept of keeper.records()) Object.assign(kept, { sessionId: id });
    world.rows.set(id, buildPersistedWorktreeSession({ id, locationPath: folderOf(id), worktreeId: `branch-${id}` }));
    world.loaded.add(id);
  };
  return { world, calls, troubles, look, lookTwice, lose, events, done, patch, hold, replace };
}

const ADD = 'add /worktrees/s1 branch-s1 owner';

describe('ManagedSessionFolder', () => {
  it('pauses a running session, adds the folder, sets it up, resumes with the resume command and tells', async () => {
    const h = harness();
    h.lose();

    await h.lookTwice();

    expect(h.calls).toEqual([
      'pause s1',
      'hold s1',
      ADD,
      'set-up setup',
      'release s1',
      'resume s1 command=true',
      'notice k-s1 s1 false',
    ]);
    expect(h.troubles).toEqual([{ kind: 'folder-recreated', key: 'k-s1', sessionId: 's1', setUpFailed: false }]);
    expect(h.events('managed_session_folder_recreated')).toEqual([
      { event: 'managed_session_folder_recreated', key: 'k-s1', sessionId: 's1' },
    ]);
    await h.lookTwice();
    expect(h.done('notice')).toHaveLength(1);
  });

  it('does nothing at one look, or at a second one sooner than 60 s', async () => {
    const h = harness();
    h.lose();

    await h.look();
    await h.look(MINUTE - 1);
    expect(h.calls).toEqual([]);

    await h.look(1);
    expect(h.done('pause')).toEqual(['pause s1']);
  });

  it('starts over when the folder was seen in between', async () => {
    const h = harness();
    h.lose();
    await h.look();
    h.world.folders.clear();
    await h.look();
    h.lose();
    await h.look();

    expect(h.calls).toEqual([]);
  });

  for (const [what, target, outcome] of [
    ['the folder cannot be read', folderOf('s1'), 'unknown'],
    ['the parent directory is away', path.dirname(folderOf('s1')), 'missing'],
    ['the parent directory cannot be read', path.dirname(folderOf('s1')), 'unknown'],
    ['the main folder of the repository is away', REPO, 'missing'],
  ] as const) {
    it(`never takes a folder as lost when ${what}`, async () => {
      const h = harness();
      h.lose();
      h.world.folders.set(target, outcome);

      for (let i = 0; i < 4; i += 1) await h.look();

      expect(h.calls).toEqual([]);
      expect(h.troubles).toEqual([]);
    });
  }

  it('repairs nothing while every folder of two or more declared sessions is away, and says so once each time', async () => {
    const h = harness(['s1', 's2']);
    h.lose('s1');
    h.world.folders.set(folderOf('s2'), 'unknown');

    for (let i = 0; i < 4; i += 1) await h.look();
    expect(h.calls).toEqual([]);
    expect(h.events('managed_session_folders_all_away')).toHaveLength(1);

    h.world.folders.clear();
    await h.look();
    h.lose('s1');
    h.lose('s2');
    await h.lookTwice();
    expect(h.calls).toEqual([]);
    expect(h.events('managed_session_folders_all_away')).toHaveLength(2);
  });

  it('repairs two lost folders of three', async () => {
    const h = harness(['s1', 's2', 's3']);
    h.lose('s1');
    h.lose('s2');

    await h.lookTwice();

    expect(h.done('add')).toEqual([ADD, 'add /worktrees/s2 branch-s2 owner']);
  });

  for (const origin of ['user', undefined] as const) {
    it(`leaves the folder of a session paused with origin ${origin ?? 'unknown'}, and tells once`, async () => {
      const h = harness();
      h.world.loaded.clear();
      h.patch('s1', { pausedAt: new Date(START).toISOString(), pausedOrigin: origin });
      h.lose();

      for (let i = 0; i < 5; i += 1) await h.look();

      expect(h.calls).toEqual([]);
      expect(h.troubles).toEqual([
        { kind: 'folder-not-recreated', key: 'k-s1', sessionId: 's1', reason: 'paused-by-person', pausedByServer: false },
      ]);
    });
  }

  it('tells again once the folder was visible in between', async () => {
    const h = harness();
    h.world.obstacle = 'branch-gone';
    h.lose();
    await h.lookTwice();
    h.world.folders.clear();
    await h.look();
    h.lose();
    await h.lookTwice();

    expect(h.troubles).toHaveLength(2);
  });

  for (const obstacle of ['branch-gone', 'branch-in-use', 'path-taken', 'worktree-locked'] as const) {
    it(`leaves a running session untouched for ${obstacle}, and tells once`, async () => {
      const h = harness();
      h.world.obstacle = obstacle;
      h.lose();

      for (let i = 0; i < 5; i += 1) await h.look();

      expect(h.calls).toEqual([]);
      expect(h.world.loaded.has('s1')).toBe(true);
      expect(h.troubles).toEqual([
        { kind: 'folder-not-recreated', key: 'k-s1', sessionId: 's1', reason: obstacle, pausedByServer: false },
      ]);
      expect(h.events('managed_session_folder_not_recreated')).toEqual([
        { event: 'managed_session_folder_not_recreated', key: 'k-s1', sessionId: 's1', reason: obstacle },
      ]);
    });
  }

  it('does nothing while another operation holds the session', async () => {
    const h = harness();
    h.world.busy.add('s1');
    h.lose();

    for (let i = 0; i < 4; i += 1) await h.look();

    expect(h.calls).toEqual([]);
    expect(h.troubles).toEqual([]);
  });

  it('asks again right before the pause whether something holds the session', async () => {
    const h = harness();
    h.lose();
    await h.look();
    h.world.states = ['running', 'not-now'];
    await h.look();

    expect(h.calls).toEqual([]);
  });

  it('adds the folder of a session the server had paused, and runs no resume command', async () => {
    const h = harness();
    h.world.loaded.clear();
    h.patch('s1', { pausedAt: new Date(START).toISOString(), pausedOrigin: 'server' });
    h.lose();

    await h.lookTwice();

    expect(h.done('pause')).toEqual([]);
    expect(h.done('resume')).toEqual(['resume s1 command=false']);
  });

  it('marks a stopped session with no pause first, then adds its folder', async () => {
    const h = harness();
    h.world.loaded.clear();
    h.lose();

    await h.lookTwice();
    expect(h.calls[0]).toBe('mark s1');
    await h.look();

    expect(h.done('add')).toEqual([ADD]);
  });

  it('runs the resume command when the folder came back by itself after this repair paused the session', async () => {
    const h = harness();
    h.lose();
    h.world.added = 'failed';
    await h.lookTwice();
    expect(h.done('resume')).toEqual([]);

    h.world.folders.clear();
    await h.look();

    expect(h.done('resume')).toEqual(['resume s1 command=true']);
    expect(h.done('notice')).toEqual([]);
  });

  it('resumes without an add when the folder came back right before the add', async () => {
    const h = harness();
    h.lose();
    h.world.added = 'not-lost';
    await h.lookTwice();
    // The add said the folder is there; the resume looks for itself and still sees it missing here.
    h.world.folders.clear();
    await h.look();

    expect(h.done('set-up')).toEqual([]);
    expect(h.done('resume')).toEqual(['resume s1 command=true']);
    expect(h.troubles).toEqual([]);
  });

  it('tries a failed add again after 1, 5, 15 and then every 60 minutes, and tells at the first only', async () => {
    const h = harness();
    h.lose();
    h.world.added = 'failed';
    await h.lookTwice();

    for (const wait of [1, 5, 15, 60, 60]) {
      const before = h.done('add').length;
      await h.look(wait * MINUTE - 1);
      expect(h.done('add')).toHaveLength(before);
      await h.look(1);
      expect(h.done('add')).toHaveLength(before + 1);
    }
    expect(h.done('resume')).toEqual([]);
    expect(h.troubles).toEqual([
      { kind: 'folder-not-recreated', key: 'k-s1', sessionId: 's1', reason: 'add-failed', pausedByServer: true },
    ]);
    expect(h.done('set-up')).toEqual([]);
  });

  it('a resume that fails after the add falls under the limit of three', async () => {
    const h = harness();
    h.lose();
    h.world.resumeFails = true;

    await h.lookTwice();
    for (let i = 0; i < 5; i += 1) await h.look();

    expect(h.done('add')).toHaveLength(1);
    expect(h.done('resume')).toEqual(Array(3).fill('resume s1 command=true'));
    expect(h.troubles.map((trouble) => trouble.kind)).toEqual(['folder-recreated', 'session-not-resumed']);
    expect(h.done('notice')).toEqual([]);
  });

  it('says that the set-up failed, and still resumes', async () => {
    const h = harness();
    h.lose();
    h.world.setUpOk = false;

    await h.lookTwice();

    expect(h.done('resume')).toHaveLength(1);
    expect(h.done('notice')).toEqual(['notice k-s1 s1 true']);
    expect(h.troubles).toMatchObject([{ kind: 'folder-recreated', setUpFailed: true }]);
  });

  it('holds the lock while a set-up has not ended, and resumes once it has timed out', async () => {
    const h = harness();
    let timeOut!: () => void;
    h.world.setUpGate = new Promise<void>((resolve) => {
      timeOut = resolve;
    });
    h.world.setUpOk = false;
    h.lose();
    await h.look();

    const looking = h.look();
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(h.calls).toEqual(['pause s1', 'hold s1', ADD, 'set-up setup']);

    timeOut();
    await looking;
    expect(h.calls.slice(4)).toEqual(['release s1', 'resume s1 command=true', 'notice k-s1 s1 true']);
  });

  for (const [name, arrange, errorName] of [
    ['git cannot be asked', (world: { gitFails: boolean }) => void (world.gitFails = true), 'TypeError'],
    ['the repository is not registered', (world: { unregistered: boolean }) => void (world.unregistered = true), undefined],
  ] as const) {
    it(`touches nothing and tells once, after 60 s, when ${name}`, async () => {
      const h = harness();
      arrange(h.world);
      h.lose();

      await h.look();
      expect(h.troubles).toEqual([]);
      await h.look();
      await h.look();

      expect(h.calls).toEqual([]);
      expect(h.troubles).toEqual([
        { kind: 'folder-not-recreated', key: 'k-s1', sessionId: 's1', reason: 'cannot-check', pausedByServer: false },
      ]);
      expect(h.events('managed_session_folder_not_recreated')).toEqual([
        {
          event: 'managed_session_folder_not_recreated',
          key: 'k-s1',
          sessionId: 's1',
          reason: 'cannot-check',
          ...(errorName ? { errorName } : {}),
        },
      ]);
    });
  }

  it('starts the 60 s over for a session that was not held in between', async () => {
    const h = harness();
    h.lose();
    await h.look();
    h.hold(false);
    await h.look();
    h.hold(true);

    await h.look();

    expect(h.calls).toEqual([]);
  });

  it('forgets its pause and its repair of a session that was not held in between', async () => {
    const h = harness();
    h.world.resumeFails = true;
    h.lose();
    await h.lookTwice();
    h.hold(false);
    await h.look();
    h.hold(true);
    h.world.resumeFails = false;
    const before = h.calls.length;

    await h.look();

    // No resume command for a pause no longer known as this repair's, and no notice left over.
    expect(h.calls.slice(before)).toEqual(['resume s1 command=false']);
    h.lose();
    await h.lookTwice();
    expect(h.done('add')).toHaveLength(2);
  });

  it('neither adds nor resumes when a person joined the pause it was making', async () => {
    const h = harness();
    h.world.joinedBy = 'user';
    h.lose();

    await h.lookTwice();
    await h.look();

    expect(h.calls).toEqual(['pause s1']);
    expect(h.troubles).toMatchObject([{ kind: 'folder-not-recreated', reason: 'paused-by-person' }]);
  });

  it('starts the 24 hours over when another session takes the entry between two checks', async () => {
    const h = harness();
    h.lose();
    await h.lookTwice();
    h.replace('s2');
    h.lose('s2');

    await h.lookTwice();

    expect(h.done('add')).toEqual([ADD, 'add /worktrees/s2 branch-s2 owner']);
  });

  it('tells a second loss within 24 hours and repairs again after them', async () => {
    const h = harness();
    h.lose();
    await h.lookTwice();
    h.lose();

    await h.lookTwice();
    await h.look(23 * HOUR);
    expect(h.done('add')).toHaveLength(1);
    expect(h.done('pause')).toHaveLength(1);
    expect(h.troubles.at(-1)).toMatchObject({ kind: 'folder-not-recreated', reason: 'repeated-loss', pausedByServer: false });

    await h.look(HOUR);
    expect(h.done('add')).toHaveLength(2);
  });

  it('leaves an orphaned session', async () => {
    const h = harness();
    h.patch('s1', { recoveryState: 'orphaned' });
    h.lose();

    await h.lookTwice();

    expect(h.calls).toEqual([]);
  });
});
