/**
 * Wakeups that can no longer do their job: the worker is gone from its live session, or the session's
 * working directory is gone. Rows on a real (in-memory) SQLite database, a fake script process and a fake
 * folder check, so no test depends on the real filesystem or on elapsed time. "Catches:" names the
 * mutation of the production code each test is meant to fail on.
 */

import { describe, it, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteConditionalWakeupRepository } from '../../repositories/sqlite-conditional-wakeup-repository.js';
import {
  ConditionalWakeupManager,
  type ConditionalWakeupNotice,
  type ConditionalWakeupSessionManager,
} from '../conditional-wakeup-manager.js';
import type { FolderCheck } from '../../lib/folder-check.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import { rootLogger } from '../../lib/logger.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const CWD = '/fake-root/parent/work';
const PARENT = '/fake-root/parent';
const MISSING: FolderCheck = { outcome: 'missing', code: 'ENOENT' };
const UNKNOWN: FolderCheck = { outcome: 'unknown', code: 'EACCES' };
const NOTICE =
  "Conditional wakeup cancelled: The session's working directory no longer exists. " +
  'Create a new conditional wakeup once it is available again.';

describe('ConditionalWakeupManager: a wakeup that cannot do its job', () => {
  let db: Kysely<Database>;
  let repository: SqliteConditionalWakeupRepository;
  let manager: ConditionalWakeupManager;
  let notices: ConditionalWakeupNotice[];
  let scripts: number;
  let exitCode: number;
  let folders: Record<string, FolderCheck>;
  /** Runs while the folder question is being answered. */
  let duringFolderCheck: (() => void) | undefined;
  /** Runs while the script's permission policy is being resolved, after the folder question. */
  let duringPolicy: (() => void) | undefined;
  let state: { live: boolean; pausing: boolean; deleting: boolean; converting: boolean; removed: boolean };
  let warnings: unknown[][];
  let warnSpy: ReturnType<typeof spyOn>;

  const spawn: SpawnAsUserFn = () => {
    scripts += 1;
    const stdin = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
    const closed = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    return toSpawnAsUserResult({
      subprocess: { exited: Promise.resolve(exitCode), stdin, stdout: closed(), stderr: closed(), kill: () => {} },
      stdin,
    });
  };

  // The worker list is deliberately empty: whether the worker is gone is the session manager's answer.
  const sessions: ConditionalWakeupSessionManager = {
    getSession: () =>
      state.live ? { type: 'quick', workers: [], locationPath: CWD, createdBy: 'user-1' } : undefined,
    isDeleting: () => state.deleting,
    isPausing: () => state.pausing,
    isConverting: () => state.converting,
    isWorkerRemovedFromLiveSession: () => state.removed,
  };

  const create = (overrides: { timeoutSeconds?: number; requestUsername?: string } = {}) =>
    manager.createWakeup({
      sessionId: 's1',
      workerId: 'w1',
      intervalSeconds: 30,
      conditionScript: 'check',
      onTrueMessage: 'true!',
      ownerUserId: 'user-1',
      ...overrides,
    });

  const settle = async () => {
    for (let i = 0; i < 200; i++) await Promise.resolve();
  };
  /** One check of `id` at `seconds` after the start, without any timer firing. */
  const checkAt = async (id: string, seconds: number) => {
    jest.setSystemTime(new Date(NOW.getTime() + seconds * 1000));
    await manager['checkCondition'](id);
    await settle();
  };
  const rows = () => repository.findAll();

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteConditionalWakeupRepository(db);
    await db
      .insertInto('sessions')
      .values({ id: 's1', type: 'quick', location_path: CWD, created_at: NOW.toISOString(), updated_at: NOW.toISOString() })
      .execute();
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    notices = [];
    scripts = 0;
    exitCode = 1;
    folders = {};
    duringFolderCheck = undefined;
    duringPolicy = undefined;
    state = { live: true, pausing: false, deleting: false, converting: false, removed: false };
    warnings = [];
    warnSpy = spyOn(rootLogger, 'warn').mockImplementation(((...args: unknown[]) => {
      warnings.push(args);
    }) as never);
    manager = new ConditionalWakeupManager(
      async (notice) => {
        notices.push(notice);
        return 'delivered';
      },
      spawn,
      sessions,
      { getRepository: () => undefined },
      null,
      async () => {
        duringPolicy?.();
        return { enabled: false, bashRules: { deny: [], ask: [], allow: [] } } as never;
      },
      undefined,
      {
        checkFolder: async (path) => {
          duringFolderCheck?.();
          return folders[path] ?? { outcome: 'ok' };
        },
      },
      repository,
    );
  });

  afterEach(async () => {
    jest.useRealTimers();
    await manager.disposeAll();
    warnSpy.mockRestore();
    await db.destroy();
  });

  describe('the worker is gone from its live session', () => {
    it('removes the wakeup before the next check, runs nothing, tells nobody and warns once', async () => {
      const { id } = await create();
      state.removed = true;

      await checkAt(id, 30);
      await checkAt(id, 60);

      // Catches: no question before the check.
      expect(scripts).toBe(0);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(notices).toEqual([]);
      expect(warnings.filter((args) => JSON.stringify(args).includes(id))).toHaveLength(1);
    });

    it('does not run the script when the worker goes while the check is being prepared', async () => {
      const { id } = await create();
      duringPolicy = () => {
        state.removed = true;
      };

      await checkAt(id, 30);

      // Catches: no second question in front of the spawn.
      expect(scripts).toBe(0);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it('is asked before the folder question: a removed worker is told nothing about the folder', async () => {
      const { id } = await create();
      folders = { [CWD]: MISSING };
      await checkAt(id, 30);
      state.removed = true;
      let asked = 0;
      duringFolderCheck = () => {
        asked += 1;
      };

      await checkAt(id, 90);

      // Catches: no question at the start of the check, or the folder question coming first.
      expect(asked).toBe(0);
      expect(notices).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it('control: a worker that only looks absent in the worker list keeps its wakeup', async () => {
      const { id } = await create();

      await checkAt(id, 30);

      // Catches: deciding from `session.workers` instead of asking (resuming, restarted under the same id).
      expect(scripts).toBe(1);
      expect(manager.listWakeups('s1')).toHaveLength(1);
    });
  });

  describe('states that keep the wakeup', () => {
    it('control: paused: no check runs while suspended, and the wakeup is kept', async () => {
      // Invariant control: a suspended wakeup is not checked, before and after this rule.
      await create();
      manager.suspendWakeupsBySession('s1');
      folders = { [CWD]: MISSING };

      jest.advanceTimersByTime(600_000);
      await settle();

      expect(scripts).toBe(0);
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });

    it('control: resuming: the check run at resume keeps a wakeup whose worker is not removed', async () => {
      // Catches: deciding from `session.workers` (empty here) in the check a resume runs.
      await create();
      manager.suspendWakeupsBySession('s1');

      manager.resumeWakeupsBySession('s1');
      await settle();

      expect(scripts).toBe(1);
      expect(await rows()).toHaveLength(1);
    });

    it('control: not restored yet: a session that is not live has its wakeup restored suspended', async () => {
      // Invariant control: restore keeps the wakeup of a session that is not live.
      await create();
      await manager.disposeAll();
      state.live = false;
      folders = { [CWD]: MISSING };
      const next = new ConditionalWakeupManager(
        async () => 'delivered', spawn, sessions, undefined, null, undefined, undefined, undefined, repository,
      );

      await next.restoreWakeups({
        isSessionLive: () => false,
        hasWorker: async () => true,
        currentOwner: async () => ({ resolved: true, username: null }),
      });

      expect(next.listWakeups('s1').map((w) => w.status)).toEqual(['suspended']);
      expect(scripts).toBe(0);
      await next.disposeAll();
    });

    it.each(['pausing', 'deleting', 'converting'] as const)(
      'control: %s: nothing is asked, run or sent, and the wakeup is kept',
      async (flag) => {
        const { id } = await create();
        folders = { [CWD]: MISSING };
        state[flag] = true;
        let asked = 0;
        duringFolderCheck = () => {
          asked += 1;
        };

        await checkAt(id, 30);
        await checkAt(id, 120);

        // Catches: the state test missing for this flag.
        expect(asked).toBe(0);
        expect(scripts).toBe(0);
        expect(notices).toEqual([]);
        expect(await rows()).toHaveLength(1);
      },
    );
  });

  describe.each([
    ['as the server user', undefined],
    ['as another OS user', 'someone-else'],
  ])('the working directory is missing (%s)', (_label, requestUsername) => {
    it('is told once, after two checks at least 60 s apart, and the wakeup stops', async () => {
      const { id } = await create({ requestUsername });
      folders = { [CWD]: MISSING };

      await checkAt(id, 0);
      await checkAt(id, 59);
      // Catches: no minimum time, or a minimum below 60 s.
      expect(notices).toEqual([]);
      expect(scripts).toBe(0);

      await checkAt(id, 60);
      await checkAt(id, 120);

      expect(notices.map((n) => [n.status, n.notificationMessage])).toEqual([['completed_blocked', NOTICE]]);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(scripts).toBe(0);
    });

    it('one check alone is never enough, however long ago it was', async () => {
      const { id } = await create({ requestUsername });
      folders = { [CWD]: MISSING };

      await checkAt(id, 600);

      // Catches: measuring the 60 s from the creation instead of the first missing answer.
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });

    it('control: a folder the server cannot look at is not missing: the script runs and the wakeup is kept', async () => {
      const { id } = await create({ requestUsername });
      folders = { [CWD]: UNKNOWN };

      await checkAt(id, 0);
      await checkAt(id, 600);

      // Catches: treating any answer but ok as missing.
      expect(scripts).toBe(2);
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });
  });

  describe('telling a missing directory from a temporary one', () => {
    it.each([
      ['found again', {}],
      ['unreadable', { [CWD]: UNKNOWN }],
      ['missing with its parent', { [CWD]: MISSING, [PARENT]: MISSING }],
    ] as const)('an answer of "%s" starts the count again', async (_label, between) => {
      const { id } = await create();
      folders = { [CWD]: MISSING };
      await checkAt(id, 0);
      folders = { ...between };
      await checkAt(id, 30);
      folders = { [CWD]: MISSING };

      await checkAt(id, 60);
      await checkAt(id, 90);

      // Catches: the first missing time surviving that answer.
      expect(notices).toEqual([]);
      await checkAt(id, 120);
      expect(notices).toHaveLength(1);
    });

    it('control: parent missing too: not reported, and the script runs as before', async () => {
      const { id } = await create();
      folders = { [CWD]: MISSING, [PARENT]: MISSING };

      await checkAt(id, 0);
      await checkAt(id, 600);

      // Catches: no parent test (a disk not mounted yet).
      expect(notices).toEqual([]);
      expect(scripts).toBe(2);
      expect(await rows()).toHaveLength(1);
    });

    it.each([1, 125])('control: a script exiting %i in an existing folder is just "not met"', async (code) => {
      const { id } = await create();
      exitCode = code;

      await checkAt(id, 0);
      await checkAt(id, 600);

      // Catches: inferring a missing folder from the exit code.
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });

    it('a pause and resume starts the count again, and the same rule applies afterwards', async () => {
      const { id } = await create();
      folders = { [CWD]: MISSING };
      await checkAt(id, 0);
      manager.suspendWakeupsBySession('s1');
      jest.setSystemTime(new Date(NOW.getTime() + 120_000));

      manager.resumeWakeupsBySession('s1');
      await settle();
      // Catches: the count surviving the pause.
      expect(notices).toEqual([]);

      await checkAt(id, 180);
      expect(notices).toHaveLength(1);
    });

    it('the timeout still applies: a timeout that comes first sends its ordinary notice only', async () => {
      await create({ timeoutSeconds: 45 });
      folders = { [CWD]: MISSING };

      jest.advanceTimersByTime(30_000);
      await settle();
      jest.advanceTimersByTime(600_000);
      await settle();

      expect(notices.map((n) => n.status)).toEqual(['completed_timeout']);
    });
  });

  describe('a change while the folder question is being answered', () => {
    const changes: Array<[string, () => void, number]> = [
      ['a pause begins', () => (state.pausing = true), 1],
      ['a deletion begins', () => (state.deleting = true), 1],
      ['a conversion begins', () => (state.converting = true), 1],
      ['the session is suspended', () => manager.suspendWakeupsBySession('s1'), 1],
      ['the worker is removed', () => (state.removed = true), 0],
    ];

    it.each(changes)('%s: a due notice is not sent', async (_label, change, rowsLeft) => {
      const { id } = await create();
      folders = { [CWD]: MISSING };
      await checkAt(id, 0);
      duringFolderCheck = change;

      await checkAt(id, 60);

      // Catches: no second look after the folder question.
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(rowsLeft);
    });

    it.each(changes)('%s: the script is not run', async (_label, change) => {
      const { id } = await create();
      duringFolderCheck = change;

      await checkAt(id, 30);

      expect(scripts).toBe(0);
    });
  });
});
