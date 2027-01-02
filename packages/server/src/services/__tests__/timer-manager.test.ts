import { describe, it, expect, mock, beforeEach, afterEach, jest, setSystemTime } from 'bun:test';
import {
  TimerManager,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  MAX_TIMERS_PER_SESSION,
  ONCE_RETRY_MS,
  computeEffectiveIntervalSeconds,
} from '../timer-manager.js';
import type { IntervalTimerInfo, TimerInfo } from '@agent-console/shared';

/** Narrow to an interval timer; the one-shot kind has no interval fields to assert on. */
function intervalOf(info: TimerInfo | undefined): IntervalTimerInfo | undefined {
  if (info !== undefined && info.kind !== 'interval') throw new Error('expected an interval timer');
  return info;
}

describe('TimerManager', () => {
  let manager: TimerManager;
  let onTick: ReturnType<typeof mock>;

  beforeEach(() => {
    onTick = mock(() => {});
    manager = new TimerManager(onTick);
  });

  afterEach(() => {
    manager.disposeAll();
  });

  describe('createTimer', () => {
    it('should return a TimerInfo with correct fields', () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'status check',
      });

      expect(timer.id).toBeString();
      expect(timer.id.length).toBeGreaterThan(0);
      expect(timer.sessionId).toBe('session-1');
      expect(timer.workerId).toBe('worker-1');
      expect(timer.intervalSeconds).toBe(60);
      expect(timer.action).toBe('status check');
      expect(timer.createdAt).toBeString();
      expect(timer.fireCount).toBe(0);
      expect(timer.lastFiredAt).toBeUndefined();
    });

    it('should throw when interval is below minimum', () => {
      expect(() =>
        manager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MIN_INTERVAL_SECONDS - 1,
          action: 'too fast',
        }),
      ).toThrow();
    });

    it('should throw when interval exceeds maximum', () => {
      expect(() =>
        manager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: MAX_INTERVAL_SECONDS + 1,
          action: 'too slow',
        }),
      ).toThrow();
    });

    it('should accept the exact minimum interval', () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: MIN_INTERVAL_SECONDS,
        action: 'min interval',
      });
      expect(timer.intervalSeconds).toBe(MIN_INTERVAL_SECONDS);
    });

    it('should accept the exact maximum interval', () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: MAX_INTERVAL_SECONDS,
        action: 'max interval',
      });
      expect(timer.intervalSeconds).toBe(MAX_INTERVAL_SECONDS);
    });

    it('should throw when session reaches the per-session timer limit', () => {
      for (let i = 0; i < MAX_TIMERS_PER_SESSION; i++) {
        manager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 60,
          action: `action-${i}`,
        });
      }

      expect(() =>
        manager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 60,
          action: 'one too many',
        }),
      ).toThrow();
    });

    it('should allow timers in different sessions independently of per-session limit', () => {
      for (let i = 0; i < MAX_TIMERS_PER_SESSION; i++) {
        manager.createTimer({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 60,
          action: `action-${i}`,
        });
      }

      // A different session should still accept timers
      const timer = manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 60,
        action: 'different session',
      });
      expect(timer.sessionId).toBe('session-2');
    });
  });

  describe('deleteTimer', () => {
    it('should return true and remove an existing timer', () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'to delete',
      });

      const result = manager.deleteTimer(timer.id);
      expect(result).toBe(true);
      expect(manager.getTimer(timer.id)).toBeUndefined();
    });

    it('should return false for a non-existent timer', () => {
      const result = manager.deleteTimer('non-existent-id');
      expect(result).toBe(false);
    });
  });

  describe('getTimer', () => {
    it('should return TimerInfo for an existing timer', () => {
      const created = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 120,
        action: 'get me',
      });

      const retrieved = manager.getTimer(created.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.action).toBe('get me');
    });

    it('should return undefined for a non-existent timer', () => {
      expect(manager.getTimer('does-not-exist')).toBeUndefined();
    });
  });

  describe('listTimers', () => {
    it('should list all timers when no sessionId filter is provided', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });
      manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 120,
        action: 'b',
      });

      const all = manager.listTimers();
      expect(all).toHaveLength(2);
    });

    it('should filter by sessionId when provided', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });
      manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 60,
        action: 'b',
      });
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 120,
        action: 'c',
      });

      const session1Timers = manager.listTimers('session-1');
      expect(session1Timers).toHaveLength(2);
      expect(session1Timers.every((t) => t.sessionId === 'session-1')).toBe(true);
    });

    it('should return an empty array when no timers exist', () => {
      expect(manager.listTimers()).toEqual([]);
    });

    it('should return an empty array when filtering by a session with no timers', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });

      expect(manager.listTimers('session-other')).toEqual([]);
    });
  });

  describe('deleteTimersBySession', () => {
    it('should delete all timers for a session and return the count', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 120,
        action: 'b',
      });
      manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 60,
        action: 'c',
      });

      const deleted = manager.deleteTimersBySession('session-1');
      expect(deleted).toBe(2);
      expect(manager.listTimers('session-1')).toEqual([]);
    });

    it('should return 0 for a session with no timers', () => {
      expect(manager.deleteTimersBySession('no-such-session')).toBe(0);
    });

    it('should not affect other sessions', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });
      manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 60,
        action: 'b',
      });

      manager.deleteTimersBySession('session-1');

      const remaining = manager.listTimers();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sessionId).toBe('session-2');
    });
  });

  describe('disposeAll', () => {
    it('tells a deleted timer from one it only dropped', () => {
      const params = { sessionId: 'session-1', workerId: 'worker-1', intervalSeconds: 60, action: 'a' };
      const deleted = manager.createTimer(params);
      const kept = manager.createTimer(params);
      manager.deleteTimer(deleted.id);
      expect(manager.isDeleted(kept.id)).toBe(false);

      manager.disposeAll();

      expect(manager.isDeleted(deleted.id)).toBe(true);
      expect(manager.isDeleted(kept.id)).toBe(false);
    });

    it('should clear all timers', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'a',
      });
      manager.createTimer({
        sessionId: 'session-2',
        workerId: 'worker-2',
        intervalSeconds: 60,
        action: 'b',
      });

      manager.disposeAll();

      expect(manager.listTimers()).toEqual([]);
    });

    it('should result in empty list from listTimers', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        action: 'x',
      });

      manager.disposeAll();

      expect(manager.listTimers()).toHaveLength(0);
      expect(manager.listTimers('session-1')).toHaveLength(0);
    });
  });

  describe('timer firing behavior', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    it('should call onTick after interval elapses', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      expect(onTick).not.toHaveBeenCalled();

      jest.advanceTimersByTime(60000);

      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('should increment fireCount on each tick', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      jest.advanceTimersByTime(60000);
      jest.advanceTimersByTime(60000);
      jest.advanceTimersByTime(60000);

      expect(onTick).toHaveBeenCalledTimes(3);
      const lastCall = onTick.mock.calls[2][0];
      expect(lastCall.fireCount).toBe(3);
    });

    it('should update lastFiredAt on each tick', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      jest.advanceTimersByTime(60000);

      const callArg = onTick.mock.calls[0][0];
      expect(callArg.lastFiredAt).toBeString();
    });

    it('should stop firing after deleteTimer', () => {
      const timer = manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);

      manager.deleteTimer(timer.id);

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('should stop firing after disposeAll', () => {
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check status',
      });

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);

      manager.disposeAll();

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);
    });
  });

  describe('restoreTimers (without repository)', () => {
    it('should return 0 when no repository is provided', async () => {
      const count = await manager.restoreTimers({ isSessionLive: () => true });
      expect(count).toBe(0);
    });
  });
  describe('suspend and resume of one timer', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    const base = { sessionId: 'session-1', workerId: 'worker-1' };

    it('suspendTimer stops one timer from firing and keeps it listed; resumeTimer re-arms it with its remaining wait', () => {
      const first = manager.createTimer({ ...base, intervalSeconds: 60, action: 'a' });
      const second = manager.createTimer({ ...base, intervalSeconds: 60, action: 'b' });

      expect(manager.suspendTimer(first.id)).toBe(true);
      jest.advanceTimersByTime(60_000);

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(onTick.mock.calls[0][0].id).toBe(second.id);
      expect(typeof manager.getTimer(first.id)?.suspendedAt).toBe('string');

      expect(manager.resumeTimer(first.id)).toBe(true);
      expect(manager.getTimer(first.id)?.suspendedAt).toBeUndefined();
      jest.advanceTimersByTime(60_000);
      expect(onTick.mock.calls.some(([ticked]) => ticked.id === first.id)).toBe(true);
    });

    it('both are no-ops for an unknown timer and for a timer already in that state', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 60, action: 'a' });

      expect(manager.suspendTimer('missing')).toBe(false);
      expect(manager.resumeTimer('missing')).toBe(false);
      expect(manager.resumeTimer(timer.id)).toBe(false);
      expect(manager.suspendTimer(timer.id)).toBe(true);
      expect(manager.suspendTimer(timer.id)).toBe(false);
    });
  });

  describe('suspend and resume by session', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    const base = { sessionId: 'session-1', workerId: 'worker-1', action: 'x' };

    it('cancels the pending fire', () => {
      manager.createTimer({ ...base, intervalSeconds: 60 });

      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(10 * 60000);

      expect(onTick).not.toHaveBeenCalled();
    });

    it('re-arms with the remaining wait, not the full interval', () => {
      manager.createTimer({ ...base, intervalSeconds: 100 });
      jest.advanceTimersByTime(30000);
      manager.suspendTimersBySession('session-1');

      jest.advanceTimersByTime(970000); // t=1000 s, paused
      manager.resumeTimersBySession('session-1');

      jest.advanceTimersByTime(69999);
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('reports the re-armed nextFireAt', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 100 });
      jest.advanceTimersByTime(30000);
      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(970000);

      manager.resumeTimersBySession('session-1');

      expect(manager.getTimer(timer.id)?.nextFireAt).toBe(new Date(Date.now() + 70000).toISOString());
    });

    it('keeps fireCount and the backoff step across suspend and resume', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 10, backoffFactor: 2 });
      jest.advanceTimersByTime(10000); // fire 1, next wait 20 s
      jest.advanceTimersByTime(20000); // fire 2, next wait 40 s
      expect(onTick).toHaveBeenCalledTimes(2);

      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(500000);
      manager.resumeTimersBySession('session-1');

      expect(manager.getTimer(timer.id)?.fireCount).toBe(2);
      jest.advanceTimersByTime(39999);
      expect(onTick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(3);
      // The chain continued at step 3: the following wait is 80 s, not a restarted 10 s.
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(80);
      expect(manager.getTimer(timer.id)?.fireCount).toBe(3);
    });

    it('fires exactly once on the next tick when no wait remained', () => {
      manager.createTimer({ ...base, intervalSeconds: 60 });
      // Move the clock past the pending fire without running timers.
      jest.setSystemTime(Date.now() + 10 * 60000);
      manager.suspendTimersBySession('session-1');

      manager.resumeTimersBySession('session-1');
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(onTick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(59000);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('is idempotent when suspended twice', () => {
      manager.createTimer({ ...base, intervalSeconds: 100 });
      jest.advanceTimersByTime(30000);
      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(50000);
      manager.suspendTimersBySession('session-1'); // must not re-measure from a later now

      manager.resumeTimersBySession('session-1');
      jest.advanceTimersByTime(69999);
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('does nothing when resuming a session that was never suspended', () => {
      manager.createTimer({ ...base, intervalSeconds: 100 });
      jest.advanceTimersByTime(30000);

      expect(manager.resumeTimersBySession('session-1')).toBe(0);

      jest.advanceTimersByTime(69999);
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('does not arm a second fire when resumed twice', () => {
      manager.createTimer({ ...base, intervalSeconds: 100 });
      manager.suspendTimersBySession('session-1');
      manager.resumeTimersBySession('session-1');
      manager.resumeTimersBySession('session-1');

      jest.advanceTimersByTime(100000);

      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('leaves another session untouched', () => {
      manager.createTimer({ ...base, sessionId: 'session-2', intervalSeconds: 60 });
      manager.createTimer({ ...base, intervalSeconds: 60 });

      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(60000);

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(onTick.mock.calls[0]?.[0].sessionId).toBe('session-2');
      expect(manager.listTimers('session-2')[0]?.suspendedAt).toBeUndefined();
    });

    it('shows suspendedAt only while suspended', () => {
      manager.createTimer({ ...base, intervalSeconds: 60 });
      expect(manager.listTimers('session-1')[0]?.suspendedAt).toBeUndefined();

      manager.suspendTimersBySession('session-1');
      expect(manager.listTimers('session-1')[0]?.suspendedAt).toBe(new Date().toISOString());

      manager.resumeTimersBySession('session-1');
      expect(manager.listTimers('session-1')[0]).not.toHaveProperty('suspendedAt');
    });

    it('resetTimer on a suspended timer resets the backoff, stays suspended, resumes with the base interval', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 10, backoffFactor: 2 });
      jest.advanceTimersByTime(10000);
      jest.advanceTimersByTime(20000);
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(40);
      manager.suspendTimersBySession('session-1');

      const reset = manager.resetTimer(timer.id);

      expect(reset?.currentIntervalSeconds).toBe(10);
      expect(reset?.fireCount).toBe(2);
      expect(reset?.suspendedAt).toBeDefined();
      jest.advanceTimersByTime(10 * 60000);
      expect(onTick).toHaveBeenCalledTimes(2);

      manager.resumeTimersBySession('session-1');
      jest.advanceTimersByTime(9999);
      expect(onTick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(3);
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(20);
    });

    it('deleteTimersBySession removes suspended timers and they never fire', () => {
      manager.createTimer({ ...base, intervalSeconds: 60 });
      manager.suspendTimersBySession('session-1');

      expect(manager.deleteTimersBySession('session-1')).toBe(1);
      manager.resumeTimersBySession('session-1');
      jest.advanceTimersByTime(10 * 60000);

      expect(onTick).not.toHaveBeenCalled();
    });
  });

  describe('computeEffectiveIntervalSeconds', () => {
    it('stays at base for factor 1', () => {
      expect(computeEffectiveIntervalSeconds(60, 1, 86400, 5)).toBe(60);
    });

    it('doubles per step and starts at base on step 0', () => {
      const waits = [0, 1, 2, 3].map((step) => computeEffectiveIntervalSeconds(60, 2, 86400, step));
      expect(waits).toEqual([60, 120, 240, 480]);
    });

    it('caps at max', () => {
      expect(computeEffectiveIntervalSeconds(60, 10, 600, 2)).toBe(600);
    });

    it('absorbs an Infinity power into the cap', () => {
      expect(computeEffectiveIntervalSeconds(60, 10, 86400, 1100)).toBe(86400);
    });

    it('rounds fractional waits up', () => {
      expect(computeEffectiveIntervalSeconds(7, 1.5, 86400, 1)).toBe(11);
    });
  });

  describe('backoff validation', () => {
    const create = (extra: { backoffFactor?: number; maxIntervalSeconds?: number }, intervalSeconds = 60) =>
      manager.createTimer({
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds,
        action: 'x',
        ...extra,
      });

    it.each([
      [0.5, 'backoffFactor 0.5 must be between 1 and 10'],
      [0, 'backoffFactor 0 must be between 1 and 10'],
      [11, 'backoffFactor 11 must be between 1 and 10'],
      [10.01, 'backoffFactor 10.01 must be between 1 and 10'],
      [Number.NaN, 'backoffFactor NaN must be between 1 and 10'],
      [Number.POSITIVE_INFINITY, 'backoffFactor Infinity must be between 1 and 10'],
    ])('rejects backoffFactor %p', (backoffFactor, message) => {
      expect(() => create({ backoffFactor })).toThrow(message);
    });

    it('accepts the factor boundaries 1 and 10', () => {
      expect(create({ backoffFactor: 1 }).backoffFactor).toBe(1);
      expect(create({ backoffFactor: 10 }).backoffFactor).toBe(10);
    });

    it('rejects maxIntervalSeconds below intervalSeconds', () => {
      expect(() => create({ backoffFactor: 2, maxIntervalSeconds: 30 })).toThrow(
        'maxIntervalSeconds 30s is below intervalSeconds 60s',
      );
    });

    it('rejects maxIntervalSeconds above the global maximum', () => {
      expect(() => create({ backoffFactor: 2, maxIntervalSeconds: 86401 })).toThrow(
        'maxIntervalSeconds 86401s exceeds maximum of 86400s',
      );
    });

    it('rejects a non-integer maxIntervalSeconds', () => {
      expect(() => create({ backoffFactor: 2, maxIntervalSeconds: 100.5 })).toThrow(
        'maxIntervalSeconds 100.5 must be an integer',
      );
    });

    it('rejects maxIntervalSeconds without backoffFactor', () => {
      expect(() => create({ maxIntervalSeconds: 600 })).toThrow(
        'maxIntervalSeconds has no effect without backoffFactor > 1',
      );
    });

    it('rejects maxIntervalSeconds with backoffFactor 1', () => {
      expect(() => create({ backoffFactor: 1, maxIntervalSeconds: 600 })).toThrow(
        'maxIntervalSeconds has no effect without backoffFactor > 1',
      );
    });

    it('accepts maxIntervalSeconds equal to intervalSeconds and to the global maximum', () => {
      expect(create({ backoffFactor: 2, maxIntervalSeconds: 60 }).maxIntervalSeconds).toBe(60);
      expect(create({ backoffFactor: 2, maxIntervalSeconds: 86400 }).maxIntervalSeconds).toBe(86400);
    });

    it('defaults to factor 1 and the global maximum', () => {
      const timer = create({});
      expect(timer.backoffFactor).toBe(1);
      expect(timer.maxIntervalSeconds).toBe(MAX_INTERVAL_SECONDS);
      expect(timer.currentIntervalSeconds).toBe(60);
    });
  });

  describe('backoff firing', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    const base = { sessionId: 'session-1', workerId: 'worker-1', action: 'x' };

    it('stretches the wait by the factor after each fire', () => {
      manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 2 });

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(119999);
      expect(onTick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(240000);
      expect(onTick).toHaveBeenCalledTimes(3);
    });

    it('stops stretching at maxIntervalSeconds', () => {
      manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 10, maxIntervalSeconds: 600 });

      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(599999);
      expect(onTick).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(600000);
      expect(onTick).toHaveBeenCalledTimes(3);
    });

    it('keeps a fixed cadence by default', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });

      for (let i = 1; i <= 3; i++) {
        jest.advanceTimersByTime(60000);
        expect(onTick).toHaveBeenCalledTimes(i);
        expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(60);
      }
    });

    it('hands onTick a payload that already describes the next wake-up', () => {
      const created = manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 2 });
      expect(created.nextFireAt).toBe(new Date(Date.now() + 60000).toISOString());

      jest.advanceTimersByTime(60000);

      const payload = onTick.mock.calls[0]?.[0];
      expect(payload.currentIntervalSeconds).toBe(120);
      expect(payload.nextFireAt).toBe(new Date(Date.now() + 120000).toISOString());
      expect(payload.fireCount).toBe(1);
    });

    it('stops a chained timer when its session is deleted', () => {
      manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 2 });
      jest.advanceTimersByTime(60000);
      expect(onTick).toHaveBeenCalledTimes(1);

      manager.deleteTimersBySession('session-1');
      jest.advanceTimersByTime(10_000_000);

      expect(onTick).toHaveBeenCalledTimes(1);
    });
  });

  describe('resetTimer', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    const base = { sessionId: 'session-1', workerId: 'worker-1', action: 'x' };

    it('returns the next wait to the base interval and keeps fireCount', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 2 });
      jest.advanceTimersByTime(60000);
      jest.advanceTimersByTime(120000);
      expect(onTick).toHaveBeenCalledTimes(2);
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(240);

      const reset = manager.resetTimer(timer.id);

      expect(reset?.fireCount).toBe(2);
      expect(reset?.currentIntervalSeconds).toBe(60);
      expect(reset?.nextFireAt).toBe(new Date(Date.now() + 60000).toISOString());
      jest.advanceTimersByTime(59999);
      expect(onTick).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(3);
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(120);
    });

    // Measured reach: removing the clearTimeout from resetTimer makes this fail
    // (the old 20 s wait still fires at t=30, a third tick); the previous shape
    // (reset right after a fire, then advance a full base interval) passed without it.
    it('does not leave the old pending wait running', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 10, backoffFactor: 2 });
      jest.advanceTimersByTime(10000);
      expect(onTick).toHaveBeenCalledTimes(1);
      expect(intervalOf(manager.getTimer(timer.id))?.currentIntervalSeconds).toBe(20);

      // Pending wait would fire at t=30 s; reset at t=15 s moves the next fire to t=25 s.
      jest.advanceTimersByTime(5000);
      manager.resetTimer(timer.id);
      jest.advanceTimersByTime(20000);

      // t=35 s: the new base fire at t=25 s only. The old wait (t=30 s) must not have fired.
      expect(onTick).toHaveBeenCalledTimes(2);
    });

    it('restarts the wait from now on a fixed-interval timer', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 60 });
      jest.advanceTimersByTime(50000);

      manager.resetTimer(timer.id);
      jest.advanceTimersByTime(59999);
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('returns a copy', () => {
      const timer = manager.createTimer({ ...base, intervalSeconds: 60, backoffFactor: 2 });
      const reset = manager.resetTimer(timer.id);
      expect(reset).toBeDefined();
      if (reset) reset.fireCount = 99;
      expect(manager.getTimer(timer.id)?.fireCount).toBe(0);
    });

    it('returns undefined for an unknown id', () => {
      expect(manager.resetTimer('nope')).toBeUndefined();
    });
  });
  describe('one-shot timers', () => {
    const base = { sessionId: 'session-1', workerId: 'worker-1', action: 'remind me' };
    const NOW = '2026-12-19T00:00:00.000Z';
    const SECOND = 1000;
    const DAY = 24 * 60 * 60 * SECOND;
    const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs).toISOString();

    beforeEach(() => {
      jest.useFakeTimers();
      setSystemTime(new Date(NOW));
    });

    afterEach(() => {
      manager.disposeAll();
      jest.useRealTimers();
    });

    it('fires once at fireAt and is removed from memory', () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });

      jest.advanceTimersByTime(60 * SECOND - 1);
      expect(onTick).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(onTick).toHaveBeenCalledTimes(1);
      const [info, fire] = onTick.mock.calls[0] as [TimerInfo, { late: boolean }];
      expect(info.id).toBe(timer.id);
      expect(info.kind).toBe('once');
      expect(info.fireCount).toBe(1);
      expect(fire.late).toBe(false);
      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(manager.listTimers()).toHaveLength(0);

      jest.advanceTimersByTime(10 * DAY);
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    /** Let the promise chain of a settled delivery attempt run. */
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    it('the tick still sees the timer in memory: it is removed only after the delivery reported', () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      let seenInTick: TimerInfo | undefined;
      onTick.mockImplementation(() => {
        seenInTick = manager.getTimer(timer.id);
        return new Promise(() => {});
      });

      jest.advanceTimersByTime(60 * SECOND);

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(seenInTick?.id).toBe(timer.id);
      expect(manager.getTimer(timer.id)).toBeDefined();
    });

    it('a listed one-shot waiting for its delivery shows fireCount 0 and no lastFiredAt; the tick still reports fireCount 1', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      onTick.mockImplementation(() => Promise.resolve('retry'));

      jest.advanceTimersByTime(60 * SECOND);
      await settle();

      const listed = manager.getTimer(timer.id);
      expect(listed?.fireCount).toBe(0);
      expect(listed?.lastFiredAt).toBeUndefined();
      expect(manager.listTimers()[0].fireCount).toBe(0);
      expect((onTick.mock.calls[0] as [TimerInfo])[0].fireCount).toBe(1);
    });

    it('worker not found: removed after one attempt', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      onTick.mockImplementation(() => Promise.resolve('gone'));

      jest.advanceTimersByTime(60 * SECOND);
      await settle();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      jest.advanceTimersByTime(10 * ONCE_RETRY_MS);
      await settle();
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('delete_timer during a retry wait stops the attempts', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      onTick.mockImplementation(() => Promise.resolve('retry'));

      jest.advanceTimersByTime(60 * SECOND);
      await settle();
      expect(manager.getTimer(timer.id)).toBeDefined();

      expect(manager.deleteTimer(timer.id)).toBe(true);
      jest.advanceTimersByTime(10 * ONCE_RETRY_MS);
      await settle();

      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('paused during a retry wait: no attempt until resume', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      onTick.mockImplementation(() => Promise.resolve('retry'));

      jest.advanceTimersByTime(60 * SECOND);
      await settle();
      manager.suspendTimersBySession('session-1');
      jest.advanceTimersByTime(10 * ONCE_RETRY_MS);
      await settle();
      expect(onTick).toHaveBeenCalledTimes(1);
      expect(manager.getTimer(timer.id)?.suspendedAt).toBeDefined();

      manager.resumeTimersBySession('session-1');
      jest.advanceTimersByTime(1);
      expect(onTick).toHaveBeenCalledTimes(2);
    });

    it('delete_timer during an in-flight attempt wins: the result is ignored', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      let resolveAttempt: (outcome: 'retry') => void = () => {};
      onTick.mockImplementation(() => new Promise((resolve) => { resolveAttempt = resolve; }));

      jest.advanceTimersByTime(60 * SECOND);
      expect(manager.deleteTimer(timer.id)).toBe(true);
      resolveAttempt('retry');
      await settle();
      jest.advanceTimersByTime(10 * ONCE_RETRY_MS);
      await settle();

      expect(manager.getTimer(timer.id)).toBeUndefined();
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('a resume during an in-flight attempt does not start a second attempt', async () => {
      manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      let resolveAttempt: (outcome: 'retry') => void = () => {};
      onTick.mockImplementation(() => new Promise((resolve) => { resolveAttempt = resolve; }));

      jest.advanceTimersByTime(60 * SECOND);
      manager.suspendTimersBySession('session-1');
      manager.resumeTimersBySession('session-1');
      jest.advanceTimersByTime(10 * SECOND);
      expect(onTick).toHaveBeenCalledTimes(1);

      resolveAttempt('retry');
      await settle();
      jest.advanceTimersByTime(ONCE_RETRY_MS);
      expect(onTick).toHaveBeenCalledTimes(2);
    });

    it('a retry result for a timer suspended during the attempt leaves it suspended', async () => {
      const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
      let resolveAttempt: (outcome: 'retry') => void = () => {};
      onTick.mockImplementation(() => new Promise((resolve) => { resolveAttempt = resolve; }));

      jest.advanceTimersByTime(60 * SECOND);
      manager.suspendTimersBySession('session-1');
      resolveAttempt('retry');
      await settle();
      jest.advanceTimersByTime(10 * ONCE_RETRY_MS);

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(manager.getTimer(timer.id)?.suspendedAt).toBeDefined();
    });

    it('a fireAt 40 days ahead does not fire early', () => {
      const delays: number[] = [];
      const realSetTimeout = globalThis.setTimeout;
      const spy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number, ...rest: unknown[]) => {
        delays.push(delay ?? 0);
        return realSetTimeout(fn, delay, ...rest);
      }) as unknown as typeof setTimeout);
      try {
        manager.createTimer({ ...base, fireAt: at(40 * DAY) });
        // Checked before any time is advanced: a wait above 2^31-1 ms fires at once on a real runtime
        // (and wedges the fake clock), so a too-long first wait must fail here, not later.
        expect(Math.max(...delays)).toBeLessThanOrEqual(DAY);

        jest.advanceTimersByTime(30 * DAY);
        expect(onTick).not.toHaveBeenCalled();
        jest.advanceTimersByTime(10 * DAY - 1);
        expect(onTick).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(onTick).toHaveBeenCalledTimes(1);
        expect(Math.max(...delays)).toBeLessThanOrEqual(DAY);
      } finally {
        spy.mockRestore();
      }
    });

    it('re-compares the wall clock on each wake instead of trusting the sum of waits', () => {
      manager.createTimer({ ...base, fireAt: at(3 * DAY) });
      jest.advanceTimersByTime(DAY); // first wake: re-armed, not fired
      expect(onTick).not.toHaveBeenCalled();

      // The wall clock jumps forward past fireAt without the pending wait elapsing.
      setSystemTime(new Date(Date.parse(NOW) + 3 * DAY + SECOND));
      jest.advanceTimersByTime(DAY);

      expect(onTick).toHaveBeenCalledTimes(1);
    });

    describe('input', () => {
      it('accepts exactly now + 10 s', () => {
        const timer = manager.createTimer({ ...base, fireAt: at(10 * SECOND) });
        expect(timer.kind === 'once' && timer.fireAt).toBe(at(10 * SECOND));
      });

      it('refuses now + 9 s', () => {
        expect(() => manager.createTimer({ ...base, fireAt: at(9 * SECOND) })).toThrow(
          'fireAt must be at least 10 seconds in the future.',
        );
      });

      it('refuses a time in the past', () => {
        expect(() => manager.createTimer({ ...base, fireAt: at(-DAY) })).toThrow(
          'fireAt must be at least 10 seconds in the future.',
        );
      });

      it('accepts exactly now + 366 days', () => {
        const timer = manager.createTimer({ ...base, fireAt: at(366 * DAY) });
        expect(timer.kind).toBe('once');
      });

      it('refuses one second beyond 366 days', () => {
        expect(() => manager.createTimer({ ...base, fireAt: at(366 * DAY + SECOND) })).toThrow(
          'fireAt must be within 366 days.',
        );
      });

      it('refuses a value with no offset', () => {
        expect(() => manager.createTimer({ ...base, fireAt: '2027-01-05T09:00:00' })).toThrow(
          'fireAt must be an ISO 8601 date and time with Z or an offset, for example 2027-01-05T09:00:00+09:00.',
        );
      });

      it('refuses a date-only value', () => {
        expect(() => manager.createTimer({ ...base, fireAt: '2027-01-05' })).toThrow(
          'fireAt must be an ISO 8601 date and time with Z or an offset',
        );
      });

      it('refuses a date that does not exist instead of rolling it over', () => {
        expect(() => manager.createTimer({ ...base, fireAt: '2027-02-30T00:00:00Z' })).toThrow(
          'fireAt is not a real date: 2027-02-30T00:00:00Z.',
        );
      });

      it('refuses hour 24 and a seconds field of 60', () => {
        expect(() => manager.createTimer({ ...base, fireAt: '2027-01-05T24:00:00Z' })).toThrow('fireAt is not a real date');
        expect(() => manager.createTimer({ ...base, fireAt: '2027-01-05T10:00:60Z' })).toThrow('fireAt is not a real date');
      });

      it('accepts +09:00 and lists the same instant in Z', () => {
        const timer = manager.createTimer({ ...base, fireAt: '2026-12-20T09:00:00+09:00' });

        expect(timer.kind === 'once' && timer.fireAt).toBe('2026-12-20T00:00:00.000Z');
        expect(timer.nextFireAt).toBe('2026-12-20T00:00:00.000Z');
        expect(manager.listTimers()[0]).toMatchObject({ kind: 'once', fireAt: '2026-12-20T00:00:00.000Z' });
      });

      it('accepts a negative offset, optional seconds and milliseconds', () => {
        const noSeconds = manager.createTimer({ ...base, fireAt: '2026-12-19T09:00-05:00' });
        const withMillis = manager.createTimer({ ...base, fireAt: '2026-12-19T09:00:00.5-05:00' });
        expect(noSeconds.kind === 'once' && noSeconds.fireAt).toBe('2026-12-19T14:00:00.000Z');
        expect(withMillis.kind === 'once' && withMillis.fireAt).toBe('2026-12-19T14:00:00.500Z');
      });

      it('counts a one-shot toward the per-session cap', () => {
        for (let i = 0; i < MAX_TIMERS_PER_SESSION; i += 1) {
          manager.createTimer({ ...base, fireAt: at(DAY) });
        }
        expect(() => manager.createTimer({ ...base, fireAt: at(DAY) })).toThrow('already has');
      });
    });

    describe('resetTimer', () => {
      it('reset refused', () => {
        const timer = manager.createTimer({ ...base, fireAt: at(DAY) });

        expect(() => manager.resetTimer(timer.id)).toThrow('A one-shot timer cannot be reset. Delete it and create a new one.');
        jest.advanceTimersByTime(DAY);
        expect(onTick).toHaveBeenCalledTimes(1);
      });
    });

    describe('pause and resume', () => {
      it('paused past its time: fires once on resume', () => {
        const timer = manager.createTimer({ ...base, fireAt: at(60 * SECOND) });
        manager.suspendTimersBySession('session-1');

        jest.advanceTimersByTime(10 * 60 * SECOND);
        expect(onTick).not.toHaveBeenCalled();
        expect(manager.getTimer(timer.id)?.suspendedAt).toBeDefined();

        manager.resumeTimersBySession('session-1');
        jest.advanceTimersByTime(1);
        jest.advanceTimersByTime(DAY);

        expect(onTick).toHaveBeenCalledTimes(1);
        expect((onTick.mock.calls[0] as [TimerInfo, { late: boolean }])[1].late).toBe(true);
        expect(manager.getTimer(timer.id)).toBeUndefined();
      });

      it('paused and resumed before its time: still fires at fireAt', () => {
        manager.createTimer({ ...base, fireAt: at(1000 * SECOND) });
        jest.advanceTimersByTime(100 * SECOND);
        manager.suspendTimersBySession('session-1');
        jest.advanceTimersByTime(300 * SECOND); // t = 400 s, paused
        manager.resumeTimersBySession('session-1');

        // fireAt is t = 1000 s; the remaining wait remembered at the pause (900 s) would land at t = 1300 s.
        jest.advanceTimersByTime(599 * SECOND);
        expect(onTick).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1 * SECOND);
        expect(onTick).toHaveBeenCalledTimes(1);
      });

      it('is late only when it fires 60 s or more after fireAt', () => {
        manager.createTimer({ sessionId: 'on-time', workerId: 'worker-1', action: 'x', fireAt: at(100 * SECOND) });
        manager.createTimer({ sessionId: 'late', workerId: 'worker-1', action: 'x', fireAt: at(100 * SECOND) });
        manager.suspendTimersBySession('on-time');
        manager.suspendTimersBySession('late');

        // An overdue one-shot fires one millisecond after its resume. 'on-time' fires 59.999 s past
        // fireAt, 'late' fires exactly 60 s past it.
        jest.advanceTimersByTime(159_998);
        manager.resumeTimersBySession('on-time');
        jest.advanceTimersByTime(1);
        manager.resumeTimersBySession('late');
        jest.advanceTimersByTime(1);

        const lateBySession = Object.fromEntries(
          (onTick.mock.calls as Array<[TimerInfo, { late: boolean }]>).map(([info, fire]) => [info.sessionId, fire.late]),
        );
        expect(lateBySession).toEqual({ 'on-time': false, late: true });
      });

      it('keeps nextFireAt equal to fireAt across the pause', () => {
        const timer = manager.createTimer({ ...base, fireAt: at(1000 * SECOND) });
        manager.suspendTimersBySession('session-1');
        jest.advanceTimersByTime(300 * SECOND);
        manager.resumeTimersBySession('session-1');

        const info = manager.getTimer(timer.id);
        expect(info?.nextFireAt).toBe(at(1000 * SECOND));
        expect(info?.suspendedAt).toBeUndefined();
      });
    });

    it('session deletion removes one-shot timers', () => {
      manager.createTimer({ ...base, fireAt: at(DAY) });
      manager.createTimer({ ...base, intervalSeconds: 60 });

      expect(manager.deleteTimersBySession('session-1')).toBe(2);

      jest.advanceTimersByTime(2 * DAY);
      expect(onTick).not.toHaveBeenCalled();
      expect(manager.listTimers()).toHaveLength(0);
    });
  });
});
