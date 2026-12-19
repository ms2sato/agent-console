import { describe, it, expect, mock, beforeEach, afterEach, jest, setSystemTime } from 'bun:test';
import type { Kysely } from 'kysely';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteTimerRepository } from '../../repositories/sqlite-timer-repository.js';
import { TimerManager } from '../timer-manager.js';
import type { IntervalTimerInfo, TimerInfo } from '@agent-console/shared';
import type { TimerRecord } from '../../repositories/timer-repository.js';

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
      const onTick2 = mock(() => {});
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

    it('issues the table delete before the tick is handed over', async () => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
      const deleteSpy = jest.spyOn(repository, 'delete');
      let deletesAtTick = -1;
      const manager2 = new TimerManager(() => {
        deletesAtTick = deleteSpy.mock.calls.length;
      }, repository);
      try {
        manager2.createTimer({ sessionId: 'session-1', workerId: 'worker-1', action: 'remind me', fireAt: at(60 * SECOND) });

        jest.advanceTimersByTime(60 * SECOND);

        expect(deletesAtTick).toBe(1);
      } finally {
        manager2.disposeAll();
        deleteSpy.mockRestore();
      }
    });

    it('restored after its time: fires once with late=true', async () => {
      await repository.save(onceRecord('once-1', at(-3 * DAY)));
      const { onTick2, manager2 } = restartedManager();
      try {
        await manager2.restoreTimers({ isSessionLive: () => true });

        expect(onTick2).toHaveBeenCalledTimes(1);
        const [info, fire] = onTick2.mock.calls[0] as unknown as [{ id: string; fireCount: number }, { late: boolean }];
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

        // Both rows were inserted before the first tick ran: the first tick still sees the other timer.
        expect(timersInMemoryAtTick).toEqual([1, 0]);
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
        expect((onTick2.mock.calls[0] as unknown as [unknown, { late: boolean }])[1].late).toBe(false);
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
});
