import { describe, it, expect, mock, beforeEach, afterEach, jest, setSystemTime } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteTimerRepository } from '../../repositories/sqlite-timer-repository.js';
import { TimerManager, ONCE_RETRY_MS, type TimerFire } from '../timer-manager.js';
import type { IntervalTimerInfo, TimerInfo } from '@agent-console/shared';
import type { TimerRecord } from '../../repositories/timer-repository.js';

import { rootLogger } from '../../lib/logger.js';

/** Narrow to an interval timer / record; the one-shot kind has no interval fields to assert on. */
function intervalOf(info: TimerInfo | undefined): IntervalTimerInfo | undefined {
  if (info !== undefined && info.kind !== 'interval') throw new Error('expected an interval timer');
  return info;
}

function intervalRecordOf(record: TimerRecord | undefined): Extract<TimerRecord, { kind: 'interval' }> {
  if (record === undefined || record.kind !== 'interval') throw new Error('expected an interval record');
  return record;
}

describe('TimerManager with persistence', () => {
  let db: Kysely<Database>;
  let repository: SqliteTimerRepository;
  let manager: TimerManager;
  let onTick: ReturnType<typeof mock>;

  beforeEach(async () => {
    db = await createDatabaseForTest();
    repository = new SqliteTimerRepository(db);
    onTick = mock(() => {});
    manager = new TimerManager(onTick, repository);
  });

  afterEach(async () => {
    manager.disposeAll();
    await db.destroy();
  });

  /** Let fire-and-forget persistence promises settle. */
  const flush = () => new Promise((r) => setTimeout(r, 10));

  describe('a target that may not receive notifications', () => {
    const base = { sessionId: 'session-1', workerId: 'shell-1', action: 'check' };

    afterEach(() => {
      jest.useRealTimers();
    });

    /** Fire the interval once, then let the tick's outcome and the row delete run on real time. */
    const fireOnce = async () => {
      jest.advanceTimersByTime(60_000);
      jest.useRealTimers();
      await flush();
    };

    it('an interval timer is deleted, row included, after the first tick that reports unsupported', async () => {
      jest.useFakeTimers();
      onTick.mockImplementation(() => Promise.resolve('unsupported'));
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });

      await fireOnce();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toHaveLength(0);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it.each(['gone', 'retry', 'delivered'])('an interval timer keeps ticking and keeps its row on %s', async (outcome) => {
      jest.useFakeTimers();
      onTick.mockImplementation(() => Promise.resolve(outcome));
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });

      await fireOnce();

      expect(manager.getTimer(timer.id)).toBeDefined();
      expect(await repository.findAll()).toHaveLength(1);
    });

    it('a one-shot is deleted, row included, on unsupported', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date('2026-12-19T00:00:00.000Z'));
      onTick.mockImplementation(() => Promise.resolve('unsupported'));
      const timer = manager.createTimer({ ...base, fireAt: '2026-12-19T00:01:00.000Z' });

      await fireOnce();
      setSystemTime();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toHaveLength(0);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    // Mutation caught: 'worker-removed' joining the outcomes an interval timer keeps ticking on, the
    // delete leaving the row, or a second warning.
    it('an interval timer whose worker is removed is deleted, row included, with one warning naming it', async () => {
      const warn = jest.spyOn(rootLogger, 'warn');
      try {
        jest.useFakeTimers();
        onTick.mockImplementation(() => Promise.resolve('worker-removed'));
        const timer = manager.createTimer({ ...base, intervalSeconds: 60 });

        await fireOnce();

        expect(manager.getTimer(timer.id)).toBeUndefined();
        expect(await repository.findAll()).toHaveLength(0);
        // rootLogger is process-global: only warnings naming this timer count.
        const mine = warn.mock.calls.filter((c) => (c[0] as { timerId?: string } | undefined)?.timerId === timer.id);
        expect(mine.map((c) => c[1])).toEqual(['Interval timer dropped: its worker no longer exists in the session']);
      } finally {
        warn.mockRestore();
      }
    });

    // Mutation caught: settleOnce treating 'worker-removed' as 'retry'. Passes without the new outcome too.
    it('a one-shot is deleted, row included, on worker-removed', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date('2026-12-19T00:00:00.000Z'));
      onTick.mockImplementation(() => Promise.resolve('worker-removed'));
      const timer = manager.createTimer({ ...base, fireAt: '2026-12-19T00:01:00.000Z' });

      await fireOnce();
      setSystemTime();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toHaveLength(0);
    });

    /** An interval tick whose outcome is reported only when `report` is called. */
    function heldTick() {
      let report: () => void = () => {};
      onTick.mockImplementation(() => new Promise((resolve) => { report = () => resolve('unsupported'); }));
      return () => report();
    }

    // These two pin the guard of the late outcome: both fail when the outcome handler deletes the row
    // without checking that the timer is still registered.
    it('a delete made during the attempt wins: the late outcome deletes nothing twice', async () => {
      jest.useFakeTimers();
      const report = heldTick();
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });
      jest.advanceTimersByTime(60_000);
      manager.deleteTimer(timer.id);
      const deletes = jest.spyOn(repository, 'delete');

      report();
      jest.useRealTimers();
      await flush();

      expect(deletes).not.toHaveBeenCalled();
    });

    it('an outcome arriving after disposeAll leaves the row for the next server run', async () => {
      jest.useFakeTimers();
      const report = heldTick();
      manager.createTimer({ ...base, intervalSeconds: 60 });
      jest.advanceTimersByTime(60_000);
      manager.disposeAll();

      report();
      jest.useRealTimers();
      await flush();

      expect(await repository.findAll()).toHaveLength(1);
    });

    it.each([
      ['suspended', (id: string) => { manager.suspendTimer(id); }],
      ['reset', (id: string) => { manager.resetTimer(id); }],
    ])('a timer %s during the attempt is still deleted', async (_label, change) => {
      jest.useFakeTimers();
      const report = heldTick();
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });
      jest.advanceTimersByTime(60_000);
      change(timer.id);

      report();
      jest.useRealTimers();
      await flush();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toHaveLength(0);
    });
  });

  describe('create persists to database', () => {
    it('should persist timer to database on create', async () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      await flush();

      const records = await repository.findAll();
      expect(records).toHaveLength(1);
      expect(records[0].id).toBe(timer.id);
      expect(records[0].sessionId).toBe('session-1');
      expect(records[0].workerId).toBe('worker-1');
      expect(intervalRecordOf(records[0]).intervalSeconds).toBe(60);
      expect(records[0].action).toBe('check status');
      expect(records[0].createdAt).toBe(timer.createdAt);
      expect(intervalRecordOf(records[0]).backoffFactor).toBe(1);
      expect(intervalRecordOf(records[0]).maxIntervalSeconds).toBe(86400);
    });

    it('should persist backoffFactor and maxIntervalSeconds', async () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'wait for a human',
        backoffFactor: 2,
        maxIntervalSeconds: 600,
      });

      await flush();

      const records = await repository.findAll();
      expect(intervalRecordOf(records[0]).backoffFactor).toBe(2);
      expect(intervalRecordOf(records[0]).maxIntervalSeconds).toBe(600);
    });
  });

  describe('delete removes from database', () => {
    it('should remove timer from database on delete', async () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      await flush();

      manager.deleteTimer(timer.id);

      await flush();

      const records = await repository.findAll();
      expect(records).toHaveLength(0);
    });

    it('should remove all session timers from database on deleteTimersBySession', async () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'action 1',
      });
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-2',
        intervalSeconds: 120,
        action: 'action 2',
      });

      await flush();

      manager.deleteTimersBySession('session-1');

      await flush();

      const records = await repository.findAll();
      expect(records).toHaveLength(0);
    });
  });

  describe('deletePersistedTimersBySession', () => {
    function record(id: string, sessionId: string) {
      return {
        kind: 'interval' as const,
        id,
        sessionId,
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
        createdAt: new Date().toISOString(),
        backoffFactor: 1,
        maxIntervalSeconds: 86400,
      };
    }

    it('removes only that session\'s rows, including ones with no timer in memory', async () => {
      await repository.save(record('t-1', 'session-1'));
      await repository.save(record('t-2', 'session-2'));

      await manager.deletePersistedTimersBySession('session-1');

      expect((await repository.findAll()).map((r) => r.id)).toEqual(['t-2']);
    });

    it('resolves without a repository', async () => {
      await new TimerManager(onTick).deletePersistedTimersBySession('session-1');
    });
  });

  describe('restoreTimers', () => {
    it('should recreate timers from database', async () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      await flush();

      // Dispose manager1 without clearing DB
      manager.disposeAll();

      // Create a new manager with the same repository
      const onTick2 = mock(() => {});
      const manager2 = new TimerManager(onTick2, repository);

      try {
        const restoredCount = await manager2.restoreTimers({ isSessionLive: () => true });
        expect(restoredCount).toBe(1);

        const timers = manager2.listTimers();
        expect(timers).toHaveLength(1);
        expect(timers[0].id).toBe(timer.id);
        expect(timers[0].sessionId).toBe('session-1');
        expect(timers[0].workerId).toBe('worker-1');
        expect(intervalOf(timers[0])?.intervalSeconds).toBe(60);
        expect(timers[0].action).toBe('check status');
        expect(timers[0].fireCount).toBe(0);
      } finally {
        manager2.disposeAll();
      }
    });

    it('should restore the backoff mode and restart at the base interval', async () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'wait for a human',
        backoffFactor: 2,
        maxIntervalSeconds: 600,
      });
      await flush();
      manager.disposeAll();

      const manager2 = new TimerManager(mock(() => {}), repository);
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });

        const restored = intervalOf(manager2.getTimer(timer.id));
        expect(restored?.backoffFactor).toBe(2);
        expect(restored?.maxIntervalSeconds).toBe(600);
        expect(restored?.currentIntervalSeconds).toBe(60);
        expect(restored?.fireCount).toBe(0);
      } finally {
        manager2.disposeAll();
      }
    });

    it('should restore a row written without the backoff columns as a fixed-interval timer', async () => {
      await db
        .insertInto('timers')
        .values({
          id: 'legacy-timer',
          session_id: 'session-1',
          worker_id: 'worker-1',
          interval_seconds: 60,
          action: 'legacy',
          created_at: new Date().toISOString(),
        } as never)
        .execute();

      const manager2 = new TimerManager(mock(() => {}), repository);
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });

        const restored = intervalOf(manager2.getTimer('legacy-timer'));
        expect(restored?.backoffFactor).toBe(1);
        expect(restored?.maxIntervalSeconds).toBe(86400);
        expect(restored?.currentIntervalSeconds).toBe(60);
      } finally {
        manager2.disposeAll();
      }
    });

    describe('with an isSessionLive predicate', () => {
      afterEach(() => {
        jest.useRealTimers();
      });

      /** Persist one timer, drop the first manager, switch to fake timers. */
      async function persistedTimerThenFakeTime(sessionId: string): Promise<string> {
        const timer = manager.createTimer({
          sessionId,
          workerId: 'worker-1',
          intervalSeconds: 60,
          action: 'check status',
        });
        await flush();
        manager.disposeAll();
        jest.useFakeTimers();
        return timer.id;
      }

      it('restores a timer of a non-live session suspended: no fire after a full interval', async () => {
        const id = await persistedTimerThenFakeTime('paused-session');
        const onTick2 = mock(() => {});
        const manager2 = new TimerManager(onTick2, repository);
        try {
          await manager2.restoreTimers({ isSessionLive: () => false });

          expect(manager2.getTimer(id)?.suspendedAt).toBeDefined();
          jest.advanceTimersByTime(10 * 60000);
          expect(onTick2).not.toHaveBeenCalled();
        } finally {
          manager2.disposeAll();
        }
      });

      it('fires one base interval after the session is resumed', async () => {
        await persistedTimerThenFakeTime('paused-session');
        const onTick2 = mock(() => {});
        const manager2 = new TimerManager(onTick2, repository);
        try {
          await manager2.restoreTimers({ isSessionLive: () => false });
          jest.advanceTimersByTime(10 * 60000);

          manager2.resumeTimersBySession('paused-session');
          jest.advanceTimersByTime(59999);
          expect(onTick2).not.toHaveBeenCalled();
          jest.advanceTimersByTime(1);
          expect(onTick2).toHaveBeenCalledTimes(1);
        } finally {
          manager2.disposeAll();
        }
      });

      it('arms a timer of a live session as before', async () => {
        const id = await persistedTimerThenFakeTime('live-session');
        const onTick2 = mock(() => {});
        const manager2 = new TimerManager(onTick2, repository);
        try {
          await manager2.restoreTimers({ isSessionLive: (sessionId) => sessionId === 'live-session' });

          expect(manager2.getTimer(id)?.suspendedAt).toBeUndefined();
          jest.advanceTimersByTime(60000);
          expect(onTick2).toHaveBeenCalledTimes(1);
        } finally {
          manager2.disposeAll();
        }
      });
    });

    it('should return count of restored timers', async () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'action 1',
      });
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-2',
        intervalSeconds: 120,
        action: 'action 2',
      });

      await flush();

      manager.disposeAll();

      const onTick2 = mock(() => {});
      const manager2 = new TimerManager(onTick2, repository);

      try {
        const restoredCount = await manager2.restoreTimers({ isSessionLive: () => true });
        expect(restoredCount).toBe(2);
      } finally {
        manager2.disposeAll();
      }
    });

    it('should return 0 with empty database', async () => {
      const onTick2 = mock(() => {});
      const manager2 = new TimerManager(onTick2, repository);

      try {
        const restoredCount = await manager2.restoreTimers({ isSessionLive: () => true });
        expect(restoredCount).toBe(0);
      } finally {
        manager2.disposeAll();
      }
    });
  });

  describe('graceful fallback', () => {
    it('should work without repository', () => {
      const noRepoManager = new TimerManager(onTick);

      try {
        const timer = noRepoManager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 60,
          action: 'volatile action',
        });

        const timers = noRepoManager.listTimers();
        expect(timers).toHaveLength(1);
        expect(timers[0].id).toBe(timer.id);

        const deleted = noRepoManager.deleteTimer(timer.id);
        expect(deleted).toBe(true);

        expect(noRepoManager.listTimers()).toHaveLength(0);
      } finally {
        noRepoManager.disposeAll();
      }
    });

    it('should return 0 from restoreTimers without repository', async () => {
      const noRepoManager = new TimerManager(onTick);

      try {
        const count = await noRepoManager.restoreTimers({ isSessionLive: () => true });
        expect(count).toBe(0);
      } finally {
        noRepoManager.disposeAll();
      }
    });
  });
  describe('one-shot timers', () => {
    const NOW = '2026-12-19T00:00:00.000Z';
    const SECOND = 1000;
    const DAY = 24 * 60 * 60 * SECOND;
    const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs).toISOString();

    afterEach(() => {
      jest.useRealTimers();
    });

    function onceRecord(id: string, fireAt: string, sessionId = 'session-1') {
      return {
        kind: 'once' as const,
        id,
        sessionId,
        workerId: 'worker-1',
        action: 'remind me',
        createdAt: NOW,
        fireAt,
      };
    }

    /** Fake time, then a fresh manager over the same table (a server restart). */
    function restartedManager() {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const onTick2 = mock((_info: TimerInfo, _fire: TimerFire) => {});
      return { onTick2, manager2: new TimerManager(onTick2, repository) };
    }

    it('persists a one-shot with its fireAt', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const timer = manager.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(DAY) });

      expect(await repository.findAll()).toEqual([{ ...onceRecord(timer.id, at(DAY)), createdAt: timer.createdAt }]);
    });

    it('fires once at fireAt and is removed from memory and the table', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const timer = manager.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(60 * SECOND) });
      expect(await repository.findAll()).toHaveLength(1);

      jest.advanceTimersByTime(60 * SECOND);

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toEqual([]);
    });

    it('a delivery that succeeds removes the row only after it succeeded', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      let resolveAttempt: (outcome: 'delivered') => void = () => {};
      const manager2 = new TimerManager(
        () => new Promise((resolve) => { resolveAttempt = resolve; }),
        repository,
      );
      try {
        const timer = manager2.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(60 * SECOND) });

        jest.advanceTimersByTime(60 * SECOND);
        await Promise.resolve();
        // The attempt is still in flight: nothing has been removed.
        expect(manager2.getTimer(timer.id)).toBeDefined();
        expect(await repository.findAll()).toHaveLength(1);

        resolveAttempt('delivered');
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(manager2.getTimer(timer.id)).toBeUndefined();
        expect(await repository.findAll()).toEqual([]);
      } finally {
        manager2.disposeAll();
      }
    });

    it('delivery refused (terminal not active): the timer stays in the list and the table, and is delivered on a later attempt with late=true', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const outcomes: Array<'retry' | 'delivered'> = ['retry', 'delivered'];
      const onTick2 = mock((_info: TimerInfo, _fire: TimerFire) => Promise.resolve(outcomes.shift()!));
      const manager2 = new TimerManager(onTick2, repository);
      try {
        const timer = manager2.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(60 * SECOND) });

        jest.advanceTimersByTime(60 * SECOND);
        for (let i = 0; i < 5; i++) await Promise.resolve();

        expect(onTick2).toHaveBeenCalledTimes(1);
        expect(onTick2.mock.calls[0][1].late).toBe(false);
        expect(manager2.getTimer(timer.id)?.nextFireAt).toBe(at(60 * SECOND));
        expect(manager2.listTimers()).toHaveLength(1);
        expect(await repository.findAll()).toHaveLength(1);

        jest.advanceTimersByTime(ONCE_RETRY_MS - 1);
        expect(onTick2).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        for (let i = 0; i < 5; i++) await Promise.resolve();

        expect(onTick2).toHaveBeenCalledTimes(2);
        expect(onTick2.mock.calls[1][1].late).toBe(true);
        expect(manager2.getTimer(timer.id)).toBeUndefined();
        expect(await repository.findAll()).toEqual([]);
      } finally {
        manager2.disposeAll();
      }
    });

    it('a retry wake before fireAt (the clock moved back): no delivery until fireAt', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const outcomes: Array<'retry' | 'delivered'> = ['retry', 'delivered'];
      const onTick2 = mock((_info: TimerInfo, _fire: TimerFire) => Promise.resolve(outcomes.shift()!));
      const manager2 = new TimerManager(onTick2, repository);
      try {
        const timer = manager2.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(60 * SECOND) });

        jest.advanceTimersByTime(60 * SECOND);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onTick2).toHaveBeenCalledTimes(1);

        // The wall clock jumps back 10 minutes while the retry wait runs; the retry wake lands before fireAt.
        setSystemTime(new Date(Date.parse(NOW) - 10 * 60 * SECOND));
        jest.advanceTimersByTime(ONCE_RETRY_MS);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onTick2).toHaveBeenCalledTimes(1);
        expect(manager2.getTimer(timer.id)).toBeDefined();

        // The retry wake sits at NOW - 9 min, so fireAt is 10 min ahead: nothing is delivered before it.
        jest.advanceTimersByTime(10 * 60 * SECOND - 1 * SECOND);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onTick2).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(1 * SECOND);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(onTick2).toHaveBeenCalledTimes(2);
        expect(manager2.getTimer(timer.id)).toBeUndefined();
      } finally {
        manager2.disposeAll();
      }
    });

    it('restored after its time for a worker with no terminal: not lost; delivered once the terminal is active', async () => {
      await repository.save(onceRecord('once-1', at(-3 * DAY)));
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const outcomes: Array<'retry' | 'delivered'> = ['retry', 'delivered'];
      const onTick2 = mock((_info: TimerInfo, _fire: TimerFire) => Promise.resolve(outcomes.shift()!));
      const manager2 = new TimerManager(onTick2, repository);
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });
        for (let i = 0; i < 5; i++) await Promise.resolve();

        expect(onTick2).toHaveBeenCalledTimes(1);
        expect(onTick2.mock.calls[0][1].late).toBe(true);
        expect(manager2.getTimer('once-1')).toBeDefined();
        expect(await repository.findAll()).toHaveLength(1);

        jest.advanceTimersByTime(ONCE_RETRY_MS);
        for (let i = 0; i < 5; i++) await Promise.resolve();

        expect(onTick2).toHaveBeenCalledTimes(2);
        expect(onTick2.mock.calls[1][1].late).toBe(true);
        expect(manager2.getTimer('once-1')).toBeUndefined();
        jest.useRealTimers();
        await flush();
        expect(await repository.findAll()).toEqual([]);
      } finally {
        manager2.disposeAll();
      }
    });

    it('restored after its time: fires once with late=true', async () => {
      await repository.save(onceRecord('once-1', at(-3 * DAY)));
      const { onTick2, manager2 } = restartedManager();
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });

        expect(onTick2).toHaveBeenCalledTimes(1);
        const [info, fire] = onTick2.mock.calls[0];
        expect(info.id).toBe('once-1');
        expect(info.fireCount).toBe(1);
        expect(fire.late).toBe(true);
        expect(manager2.getTimer('once-1')).toBeUndefined();

        jest.advanceTimersByTime(5 * DAY);
        expect(onTick2).toHaveBeenCalledTimes(1);
        jest.useRealTimers();
        await flush();
        expect(await repository.findAll()).toEqual([]);
      } finally {
        manager2.disposeAll();
      }
    });

    it('restored after its time: the fire comes after restore has completed', async () => {
      await repository.save(onceRecord('once-1', at(-DAY)));
      await repository.save(onceRecord('once-2', at(-DAY)));
      restartedManager();
      const timersInMemoryAtTick: number[] = [];
      const ticking: TimerManager = new TimerManager(() => {
        timersInMemoryAtTick.push(ticking.listTimers().length);
      }, repository);
      try {
        await ticking.restoreTimers({ isSessionLive: () => true });

        // Both rows were inserted before the first tick ran, and a one-shot stays in memory until its own
        // delivery is settled: the first tick sees both, the second sees only itself.
        expect(timersInMemoryAtTick).toEqual([2, 1]);
      } finally {
        ticking.disposeAll();
      }
    });

    it('restored before its time: fires at fireAt, not at restore + something', async () => {
      await repository.save(onceRecord('once-1', at(500 * SECOND)));
      const { onTick2, manager2 } = restartedManager();
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });

        expect(manager2.getTimer('once-1')?.nextFireAt).toBe(at(500 * SECOND));
        jest.advanceTimersByTime(499 * SECOND);
        expect(onTick2).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1 * SECOND);
        expect(onTick2).toHaveBeenCalledTimes(1);
        expect(onTick2.mock.calls[0][1].late).toBe(false);
      } finally {
        manager2.disposeAll();
      }
    });

    it('restored for a paused session stays suspended', async () => {
      await repository.save(onceRecord('once-1', at(500 * SECOND)));
      const { onTick2, manager2 } = restartedManager();
      try {
        await manager2.restoreTimers({ isSessionLive: () => false });

        const info = manager2.getTimer('once-1');
        expect(info?.suspendedAt).toBeDefined();
        expect(info?.nextFireAt).toBe(at(500 * SECOND));
        jest.advanceTimersByTime(100 * SECOND);
        expect(onTick2).not.toHaveBeenCalled();
        expect(await repository.findAll()).toHaveLength(1);

        // Resumed before its time: still fires at fireAt, not a remembered wait later.
        manager2.resumeTimersBySession('session-1');
        jest.advanceTimersByTime(399 * SECOND);
        expect(onTick2).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1 * SECOND);
        expect(onTick2).toHaveBeenCalledTimes(1);
      } finally {
        manager2.disposeAll();
      }
    });
  });

  describe('createIntervalTimerWithSave', () => {
    it("reports 'saved' once the row is written, and the row is there", async () => {
      const { timer, saved } = manager.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });

      expect(await saved).toBe('saved');
      expect((await repository.findAll()).map((r) => r.id)).toContain(timer.id);
    });

    it("reports 'failed' when the save fails, and the timer is still running (volatile)", async () => {
      const original = repository.save.bind(repository);
      repository.save = async () => {
        throw new Error('disk full');
      };
      try {
        const { timer, saved } = manager.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });

        expect(await saved).toBe('failed');
        expect(manager.getTimer(timer.id)).toBeDefined();
        expect(await repository.findAll()).toEqual([]);
      } finally {
        repository.save = original;
      }
    });

    it("reports 'volatile' without a repository, and the answer is still there long after the save would have settled", async () => {
      const volatile = new TimerManager(() => {});
      const { saved } = volatile.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });
      await flush();

      expect(await saved).toBe('volatile');
      volatile.disposeAll();
    });

    it('the plain createTimer is unchanged: it returns the timer itself, saved in the background', async () => {
      const timer = manager.createTimer({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });
      await flush();

      expect(timer.kind).toBe('interval');
      expect((await repository.findAll()).map((r) => r.id)).toEqual([timer.id]);
    });
  });

  describe('deleteTimerAwaitingRow', () => {
    it('removes the timer from memory and waits until its row is gone', async () => {
      const { timer, saved } = manager.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });
      await saved;

      expect(await manager.deleteTimerAwaitingRow(timer.id)).toBe(true);

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(await repository.findAll()).toEqual([]);
    });

    it('answers false when the row delete fails, and the row survives', async () => {
      const { timer, saved } = manager.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });
      await saved;
      const original = repository.delete.bind(repository);
      repository.delete = async () => {
        throw new Error('disk full');
      };
      try {
        expect(await manager.deleteTimerAwaitingRow(timer.id)).toBe(false);
        expect(manager.getTimer(timer.id)).toBeUndefined();
        expect((await repository.findAll()).map((r) => r.id)).toEqual([timer.id]);
      } finally {
        repository.delete = original;
      }
    });

    it('deletes the row of a timer that is no longer in memory', async () => {
      const { timer, saved } = manager.createIntervalTimerWithSave({ sessionId: 's', workerId: 'w', intervalSeconds: 60, action: 'a' });
      await saved;
      manager.disposeAll();

      expect(await manager.deleteTimerAwaitingRow(timer.id)).toBe(true);
      expect(await repository.findAll()).toEqual([]);
    });
  });
});
