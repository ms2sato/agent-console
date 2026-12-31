/**
 * Conditional wakeups across a server restart: rows on a real (in-memory)
 * SQLite database, and a "restart" is a second manager over the same database.
 * The condition script is a fake process that exits only when the test says so.
 */

import { describe, it, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteConditionalWakeupRepository } from '../../repositories/sqlite-conditional-wakeup-repository.js';
import type {
  ConditionalWakeupRecord,
  ConditionalWakeupRepository,
} from '../../repositories/conditional-wakeup-repository.js';
import {
  ConditionalWakeupManager,
  LOST_WAKEUP_MESSAGE,
  MAX_WAKEUPS_PER_SESSION,
  type ConditionalWakeupNotice,
  type ConditionalWakeupSessionManager,
  type CurrentSessionOwner,
} from '../conditional-wakeup-manager.js';
import type { OnceDeliveryOutcome } from '../timer-manager.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import { SessionConversionConflictError, SessionDeletingError } from '../../lib/errors.js';
import { rootLogger } from '../../lib/logger.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const OWNER = 'user-1';

interface Spawned {
  command: string;
  username: string | null | undefined;
  killed: boolean;
  exit: (code: number) => void;
}

describe('ConditionalWakeupManager persistence', () => {
  let db: Kysely<Database>;
  let repository: SqliteConditionalWakeupRepository;
  let spawned: Spawned[];
  let notices: ConditionalWakeupNotice[];
  let rowsAtDelivery: number[];
  let outcome: OnceDeliveryOutcome | 'throw';
  let managers: ConditionalWakeupManager[];
  let state: { live: boolean; pausing: boolean; deleting: boolean; converting: boolean; owner: string };
  let currentOwner: () => Promise<CurrentSessionOwner>;
  const ownedBy = (username: string | null) => {
    currentOwner = async () => ({ resolved: true, username });
  };
  const originalAuthMode = process.env.AUTH_MODE;

  const spawn: SpawnAsUserFn = (opts) => {
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const entry: Spawned = { command: opts.command, username: opts.username, killed: false, exit: resolveExit };
    spawned.push(entry);
    const stdin = { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) };
    const closed = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    return toSpawnAsUserResult({
      subprocess: {
        exited,
        stdin,
        stdout: closed(),
        stderr: closed(),
        kill: () => {
          entry.killed = true;
          resolveExit(137);
        },
      },
      stdin,
    });
  };

  const sessions: ConditionalWakeupSessionManager = {
    getSession: () =>
      state.live ? { type: 'quick', workers: [], locationPath: '/tmp/s1', createdBy: state.owner } : undefined,
    isDeleting: () => state.deleting,
    isPausing: () => state.pausing,
    isConverting: () => state.converting,
    isWorkerRemovedFromLiveSession: () => false,
  };

  /** A server process: a manager over the shared database. */
  function boot(repo: ConditionalWakeupRepository = repository): ConditionalWakeupManager {
    const manager = new ConditionalWakeupManager(
      async (notice) => {
        rowsAtDelivery.push((await repository.findAll()).length);
        notices.push(notice);
        if (outcome === 'throw') throw new Error('delivery exploded');
        return outcome;
      },
      spawn,
      sessions,
      undefined,
      null,
      undefined,
      undefined,
      // The session's folder is a made-up path.
      { checkFolder: async () => ({ outcome: 'ok' }) },
      repo,
    );
    managers.push(manager);
    return manager;
  }

  const restore = (manager: ConditionalWakeupManager, hasWorker = true) =>
    manager.restoreWakeups({
      isSessionLive: () => state.live,
      hasWorker: async () => hasWorker,
      currentOwner: () => currentOwner(),
    });

  const record = (overrides: Partial<ConditionalWakeupRecord> = {}): ConditionalWakeupRecord => ({
    id: 'wk-1',
    sessionId: 's1',
    workerId: 'w1',
    intervalSeconds: 30,
    conditionScript: 'check',
    onTrueMessage: 'true!',
    timeoutSeconds: null,
    onTimeoutMessage: null,
    timeoutDeadlineAt: null,
    timeoutRemainingMs: null,
    requestUsername: null,
    createdAt: NOW.toISOString(),
    ...overrides,
  });

  const timed = (deadlineInMs: number, overrides: Partial<ConditionalWakeupRecord> = {}) =>
    record({
      timeoutSeconds: 600,
      onTimeoutMessage: 'late',
      timeoutDeadlineAt: new Date(NOW.getTime() + deadlineInMs).toISOString(),
      ...overrides,
    });

  const create = (manager: ConditionalWakeupManager, overrides: { timeoutSeconds?: number; requestUsername?: string } = {}) =>
    manager.createWakeup({
      sessionId: 's1',
      workerId: 'w1',
      intervalSeconds: 30,
      conditionScript: 'check',
      onTrueMessage: 'true!',
      ownerUserId: OWNER,
      ...overrides,
    });

  const settle = async () => {
    for (let i = 0; i < 200; i++) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    await settle();
  };
  const exit = async (index: number, code: number) => {
    spawned[index]!.exit(code);
    await settle();
  };
  const rows = () => repository.findAll();
  const statuses = () => notices.map((n) => n.status);

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteConditionalWakeupRepository(db);
    await db
      .insertInto('sessions')
      .values({ id: 's1', type: 'quick', location_path: '/tmp/s1', created_at: NOW.toISOString(), updated_at: NOW.toISOString() })
      .execute();
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    spawned = [];
    notices = [];
    rowsAtDelivery = [];
    managers = [];
    outcome = 'delivered';
    ownedBy(null);
    state = { live: true, pausing: false, deleting: false, converting: false, owner: OWNER };
  });

  afterEach(async () => {
    jest.useRealTimers();
    for (const manager of managers) await manager.disposeAll();
    await db.destroy();
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  describe('rows', () => {
    it('create writes the row with the deadline and the frozen username', async () => {
      const wakeup = await create(boot(), { timeoutSeconds: 600, requestUsername: 'alice' });

      expect(await rows()).toEqual([
        timed(600_000, { id: wakeup.id, onTimeoutMessage: null, requestUsername: 'alice' }),
      ]);
    });

    it('a failed insert rejects the create and arms nothing', async () => {
      const manager = boot();

      await expect(
        manager.createWakeup({ sessionId: 'no-such-session', workerId: 'w1', intervalSeconds: 30, conditionScript: 'check', onTrueMessage: 'x', ownerUserId: OWNER }),
      ).rejects.toThrow();
      await advance(120_000);

      expect(manager.listWakeups('no-such-session')).toEqual([]);
      expect(spawned).toHaveLength(0);
    });

    it('disposeAll deletes no row', async () => {
      const manager = boot();
      await create(manager);
      await create(manager, { timeoutSeconds: 600 });

      await manager.disposeAll();

      expect(await rows()).toHaveLength(2);
      expect(notices).toEqual([]);
    });

    it('the tool delete and the session delete remove rows, also rows with no in-memory wakeup', async () => {
      const manager = boot();
      const first = await create(manager);
      await create(manager);

      await manager.deleteWakeup(first.id);
      expect(await rows()).toHaveLength(1);
      await boot().deleteWakeupsBySession('s1');
      expect(await rows()).toEqual([]);
    });

    it('a completion records the notification before the row is deleted', async () => {
      await create(boot());

      await advance(30_000);
      await exit(0, 0);

      expect(statuses()).toEqual(['completed_true']);
      expect(rowsAtDelivery).toEqual([1]);
      expect(await rows()).toEqual([]);
    });

    it.each(['gone', 'retry', 'throw'] as const)('a %s delivery keeps the row only when it can be repeated', async (result) => {
      outcome = result;
      const manager = boot();
      await create(manager);

      await advance(30_000);
      await exit(0, 0);

      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toHaveLength(result === 'gone' ? 0 : 1);
    });

    it('suspend and resume keep exactly one of the two timeout columns', async () => {
      const manager = boot();
      await create(manager, { timeoutSeconds: 600 });
      await advance(10_000);

      manager.suspendWakeupsBySession('s1');
      await settle();
      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: null, timeoutRemainingMs: 590_000 });

      await advance(100_000);
      manager.resumeWakeupsBySession('s1');
      await settle();
      expect((await rows())[0]).toMatchObject({
        timeoutDeadlineAt: new Date(NOW.getTime() + 700_000).toISOString(),
        timeoutRemainingMs: null,
      });
    });

    it('a wakeup without a timeout keeps both columns NULL through suspend and resume', async () => {
      const manager = boot();
      await create(manager);

      manager.suspendWakeupsBySession('s1');
      manager.resumeWakeupsBySession('s1');
      await settle();

      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: null, timeoutRemainingMs: null });
    });
  });

  describe('restore', () => {
    it('restores nothing from no rows', async () => {
      expect(await restore(boot())).toBe(0);
      expect(spawned).toHaveLength(0);
    });

    it('checks once at once, then at the interval, and a second call does nothing', async () => {
      await repository.insert(record());
      const manager = boot();

      expect(await restore(manager)).toBe(1);
      await settle();
      expect(spawned).toHaveLength(1);
      expect(await restore(manager)).toBe(0);
      await exit(0, 1);
      await advance(30_000);

      expect(spawned).toHaveLength(2);
      expect(manager.listWakeups('s1')).toHaveLength(1);
    });

    it('a condition that became true while the server was down reports once', async () => {
      const before = boot();
      await create(before);
      await before.disposeAll();

      await restore(boot());
      await settle();
      await exit(0, 0);
      await advance(120_000);

      expect(statuses()).toEqual(['completed_true']);
      expect(await rows()).toEqual([]);
    });

    it('a timeout keeps the wall-clock time that remains', async () => {
      await repository.insert(timed(45_000));
      await restore(boot());
      await settle();
      await exit(0, 1);

      await advance(44_999);
      expect(notices).toEqual([]);
      await advance(1);

      expect(statuses()).toEqual(['completed_timeout']);
      expect(notices[0]!.notificationMessage).toBe('late');
    });

    it.each([
      ['exactly now', 0],
      ['long past', -3_600_000],
    ])('deadline %s: one check, then the timeout', async (_label, deadlineInMs) => {
      await repository.insert(timed(deadlineInMs));
      await restore(boot());
      await settle();
      expect(spawned).toHaveLength(1);
      expect(notices).toEqual([]);

      await exit(0, 1);
      await advance(120_000);

      expect(statuses()).toEqual(['completed_timeout']);
      expect(spawned).toHaveLength(1);
    });

    it('a passed deadline with a true condition reports completed_true only', async () => {
      await repository.insert(timed(-1000));
      await restore(boot());
      await settle();

      await exit(0, 0);
      await advance(120_000);

      expect(statuses()).toEqual(['completed_true']);
    });

    it('a last check that hangs longer than the interval is killed and times out', async () => {
      await repository.insert(timed(-1000));
      await restore(boot());

      await advance(29_999);
      expect(notices).toEqual([]);
      await advance(1);

      expect(spawned[0]!.killed).toBe(true);
      expect(statuses()).toEqual(['completed_timeout']);
    });

    it('restores a paused session suspended, with the remaining wait from the row', async () => {
      state.live = false;
      await repository.insert(record({ timeoutSeconds: 600, timeoutRemainingMs: 5000 }));
      const manager = boot();
      await restore(manager);
      await advance(120_000);

      expect(manager.getWakeup('wk-1')?.status).toBe('suspended');
      expect(spawned).toHaveLength(0);

      state.live = true;
      manager.resumeWakeupsBySession('s1');
      await settle();
      await exit(0, 1);
      await advance(5000);
      expect(statuses()).toEqual(['completed_timeout']);
    });

    it('a not-live session with a deadline keeps the rest of it, never below zero, and checks on resume before timing out', async () => {
      state.live = false;
      await repository.insert(timed(-5000));
      const manager = boot();
      await restore(manager);
      await settle();
      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: null, timeoutRemainingMs: 0 });

      state.live = true;
      manager.resumeWakeupsBySession('s1');
      await settle();
      expect(spawned).toHaveLength(1);
      await exit(0, 0);

      expect(statuses()).toEqual(['completed_true']);
    });

    it('counts restored wakeups toward the cap', async () => {
      state.live = false;
      for (let i = 0; i < MAX_WAKEUPS_PER_SESSION; i++) await repository.insert(record({ id: `wk-${i}` }));
      const manager = boot();

      expect(await restore(manager)).toBe(MAX_WAKEUPS_PER_SESSION);
      await expect(create(manager)).rejects.toThrow(/max/);
    });

    it.each([
      ['NULL (no owner)', null, 'none'],
      ['the frozen name (multi-user)', 'some-other-user', 'multi-user'],
    ])('runs the check with request_username %s', async (_label, requestUsername, authMode) => {
      process.env.AUTH_MODE = authMode;
      await repository.insert(record({ requestUsername }));
      ownedBy(requestUsername);

      await restore(boot());
      await settle();

      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.username ?? null).toBe(requestUsername);
    });

    it('does not arm a row of a previous owner: one lost notice, and the row is gone', async () => {
      await repository.insert(record({ requestUsername: 'alice' }));
      ownedBy('bob');

      expect(await restore(boot())).toBe(0);
      await advance(120_000);

      expect(spawned).toHaveLength(0);
      expect(statuses()).toEqual(['lost']);
      expect(await rows()).toEqual([]);
    });

    it('arms a single-user row, which holds the server user name of its owner', async () => {
      process.env.AUTH_MODE = 'none';
      await repository.insert(record({ requestUsername: 'server-user' }));
      ownedBy('server-user');

      expect(await restore(boot())).toBe(1);
      await settle();

      expect(spawned).toHaveLength(1);
      expect(notices).toEqual([]);
    });

    it('keeps the row and runs no check when the owner lookup throws', async () => {
      await repository.insert(record({ requestUsername: 'alice' }));
      currentOwner = async () => {
        throw new Error('database is locked');
      };
      const manager = boot();

      expect(await restore(manager)).toBe(0);
      await advance(120_000);

      expect(spawned).toHaveLength(0);
      expect(notices).toEqual([]);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });

    it('reports the lost row of a paused session with another owner on its resume', async () => {
      state.live = false;
      await repository.insert(record({ requestUsername: 'alice' }));
      ownedBy('bob');
      const manager = boot();
      await restore(manager);
      await settle();
      expect(notices).toEqual([]);
      expect(manager.listWakeups('s1')).toEqual([]);

      manager.resumeWakeupsBySession('s1');
      await settle();

      expect(statuses()).toEqual(['lost']);
      expect(spawned).toHaveLength(0);
      expect(await rows()).toEqual([]);
    });

    it.each([
      ['a row with a username', 'alice'],
      ['a NULL row', null],
    ])('treats an owner who is no longer a user as a mismatch for %s', async (_label, requestUsername) => {
      await repository.insert(record({ requestUsername }));
      currentOwner = async () => ({ resolved: false });

      expect(await restore(boot())).toBe(0);
      await settle();

      expect(spawned).toHaveLength(0);
      expect(statuses()).toEqual(['lost']);
      expect(await rows()).toEqual([]);
    });

    it('deletes the row of a worker that no longer exists, silently', async () => {
      await repository.insert(record());

      expect(await restore(boot(), false)).toBe(0);

      expect(await rows()).toEqual([]);
      expect(notices).toEqual([]);
    });

    it.each([
      ['both timeout columns', { timeoutSeconds: 60, timeoutDeadlineAt: NOW.toISOString(), timeoutRemainingMs: 1 }],
      ['a timeout with neither column', { timeoutSeconds: 60 }],
      ['a column without a timeout', { timeoutRemainingMs: 1 }],
      ['an interval below the minimum', { intervalSeconds: 1 }],
      ['an interval above the maximum', { intervalSeconds: 86_401 }],
      ['an unparseable creation date', { createdAt: 'yesterday' }],
      ['an unparseable deadline', { timeoutSeconds: 60, timeoutDeadlineAt: 'soon' }],
    ])('%s is reported as lost once and deleted', async (_label, overrides) => {
      await repository.insert(record(overrides));
      const manager = boot();

      expect(await restore(manager)).toBe(0);
      await settle();

      expect(statuses()).toEqual(['lost']);
      expect(notices[0]).toMatchObject({ sessionId: 's1', workerId: 'w1', notificationMessage: LOST_WAKEUP_MESSAGE });
      expect(rowsAtDelivery).toEqual([1]);
      expect(await rows()).toEqual([]);
      expect(spawned).toHaveLength(0);
    });

    it('holds the lost notice of a paused session until its resume', async () => {
      state.live = false;
      await repository.insert(record({ timeoutSeconds: 60 }));
      const manager = boot();
      await restore(manager);
      await settle();
      expect(notices).toEqual([]);
      expect(await rows()).toHaveLength(1);

      manager.resumeWakeupsBySession('s1');
      manager.resumeWakeupsBySession('s1');
      await settle();

      expect(statuses()).toEqual(['lost']);
      expect(await rows()).toEqual([]);
    });

    it('reports rows it could not load as an error, and does not throw', async () => {
      const error = spyOn(rootLogger, 'error').mockImplementation((() => {}) as never);
      try {
        const manager = boot({
          insert: (r) => repository.insert(r),
          updateTimeout: (id, s) => repository.updateTimeout(id, s),
          delete: (id) => repository.delete(id),
          deleteBySessionId: (id) => repository.deleteBySessionId(id),
          findAll: async () => {
            throw new Error('database is locked');
          },
        });

        expect(await restore(manager)).toBe(0);
        expect(error).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }
    });

    it('logs no script and no message', async () => {
      const calls: unknown[] = [];
      const spies = (['info', 'warn', 'error'] as const).map((level) =>
        spyOn(rootLogger, level).mockImplementation(((...args: unknown[]) => {
          calls.push(args);
        }) as never),
      );
      try {
        await repository.insert(record({ intervalSeconds: 1, conditionScript: 'SECRET-SCRIPT', onTrueMessage: 'SECRET-MESSAGE' }));
        outcome = 'throw';
        await restore(boot());
        await settle();
        // Positive control: the spies do see the manager's lines.
        expect(JSON.stringify(calls)).toContain('cannot be restored');
        expect(JSON.stringify(calls)).not.toContain('SECRET');
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  describe('a create whose insert is pending', () => {
    let release: () => void;
    let heldRepository: ConditionalWakeupRepository;

    beforeEach(() => {
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      heldRepository = {
        insert: async (r) => {
          await held;
          await repository.insert(r);
        },
        updateTimeout: (id, s) => repository.updateTimeout(id, s),
        delete: (id) => repository.delete(id),
        deleteBySessionId: (id) => repository.deleteBySessionId(id),
        findAll: () => repository.findAll(),
      };
    });

    it.each([
      ['the session is deleting', () => { state.deleting = true; }, SessionDeletingError],
      ['a conversion holds the session', () => { state.converting = true; }, SessionConversionConflictError],
      ['the session changed owner', () => { state.owner = 'shared'; }, SessionConversionConflictError],
    ])('is abandoned when %s', async (_label, change, errorClass) => {
      const manager = boot(heldRepository);
      const pending = create(manager).catch((err: unknown) => err);

      change();
      release();
      expect(await pending).toBeInstanceOf(errorClass);
      await advance(120_000);

      expect(await rows()).toEqual([]);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(spawned).toHaveLength(0);
    });

    it('is abandoned when the session\'s wakeups were deleted meanwhile', async () => {
      const manager = boot(heldRepository);
      const pending = create(manager).catch((err: unknown) => err);

      await manager.deleteWakeupsBySession('s1');
      release();
      expect(await pending).toBeInstanceOf(SessionConversionConflictError);

      expect(await rows()).toEqual([]);
    });

    it.each([
      ['pausing', () => { state.pausing = true; }],
      ['no longer live', () => { state.live = false; }],
    ])('arms suspended when the session is %s', async (_label, change) => {
      const manager = boot(heldRepository);
      const pending = create(manager, { timeoutSeconds: 600 });

      change();
      release();
      const wakeup = await pending;
      await advance(120_000);

      expect(wakeup.status).toBe('suspended');
      expect(spawned).toHaveLength(0);
      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: null, timeoutRemainingMs: 600_000 });
    });

    it('counts the timeout from before the insert', async () => {
      const manager = boot(heldRepository);
      const pending = create(manager, { timeoutSeconds: 600 });

      await advance(100_000);
      release();
      await pending;
      await settle();
      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: new Date(NOW.getTime() + 600_000).toISOString() });
      await advance(499_999);
      expect(statuses()).toEqual([]);
      await advance(1);

      expect(statuses()).toEqual(['completed_timeout']);
    });

    it('still completes when the deadline passed during the insert', async () => {
      const manager = boot(heldRepository);
      const pending = create(manager, { timeoutSeconds: 60 });

      await advance(90_000);
      release();
      await pending;
      await advance(1);

      expect(statuses()).toEqual(['completed_timeout']);
      expect(manager.listWakeups('s1')).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it.each([
      ['part of the wait', 100_000, 500_000],
      ['the whole wait', 700_000, 0],
    ])('arms suspended with what is left after the insert took %s', async (_label, insertMs, leftMs) => {
      const manager = boot(heldRepository);
      const pending = create(manager, { timeoutSeconds: 600 });

      await advance(insertMs);
      state.pausing = true;
      release();
      await pending;

      expect((await rows())[0]).toMatchObject({ timeoutDeadlineAt: null, timeoutRemainingMs: leftMs });
    });

    it('keeps the row and arms nothing when the manager was disposed meanwhile', async () => {
      const manager = boot(heldRepository);
      const pending = create(manager);

      await manager.disposeAll();
      release();
      await pending;
      await advance(120_000);

      expect(await rows()).toHaveLength(1);
      expect(spawned).toHaveLength(0);
      expect(manager.listWakeups('s1')).toEqual([]);
    });

    it('counts toward the cap', async () => {
      const manager = boot(heldRepository);
      const pending = Array.from({ length: MAX_WAKEUPS_PER_SESSION }, () => create(manager));

      await expect(create(manager)).rejects.toThrow(/max/);

      release();
      await Promise.all(pending);
      await expect(create(manager)).rejects.toThrow(/max/);
    });
  });
});
