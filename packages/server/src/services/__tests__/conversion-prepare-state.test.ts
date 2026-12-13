/**
 * Sibling test for `ConversionPrepareState`. Every test drives `onActivity`, the
 * callback the server's activity events reach; none sets a flag.
 */
import { describe, it, expect, jest } from 'bun:test';
import type { AgentActivityState } from '@agent-console/shared';
import { ConversionPrepareState } from '../conversion-prepare-state.js';

const SID = 'session-1';
const WORKER = 'worker-1';
const STARTED_AT = '2026-12-13T00:00:00.000Z';

function setup() {
  const counts = { wakeups: 0, processes: 0 };
  const broadcasts: Array<ReturnType<ConversionPrepareState['read']>> = [];
  const state: ConversionPrepareState = new ConversionPrepareState({
    findTerminalWorker: () => null,
    countWakeups: () => counts.wakeups,
    countProcesses: () => counts.processes,
    broadcastSession: async (sessionId) => {
      broadcasts.push(state.read(sessionId));
    },
    now: () => new Date(STARTED_AT),
  });
  const emit = (...states: AgentActivityState[]) => {
    for (const s of states) state.onActivity(SID, WORKER, s);
  };
  /** As a prepare does: the entry, the hand-off of the message, then the publication. */
  const prepare = () => {
    state.begin(SID, WORKER);
    state.markHandedOff(SID);
    state.publish(SID);
  };
  const ready = () => state.read(SID)?.ready;
  return { state, counts, broadcasts, emit, prepare, ready };
}

describe('when the worker counts as having worked on the prepare message', () => {
  it('an idle worker is ready only after a forced idle, then active, then idle', () => {
    const { emit, prepare, ready } = setup();
    prepare();
    expect(ready()).toBe(false);

    emit('idle');
    expect(ready()).toBe(false);
    emit('active');
    expect(ready()).toBe(false);
    emit('idle');
    expect(ready()).toBe(true);
  });

  it('a worker that was busy is not made ready by an idle event alone', () => {
    const { emit, prepare, ready } = setup();
    emit('active'); // its state when the message is sent
    prepare();

    emit('idle');

    expect(ready()).toBe(false);
  });

  it('queued behind a running turn, the idle of that turn does not count', () => {
    const { emit, prepare, ready } = setup();
    emit('active');
    prepare();

    emit('idle');
    expect(ready()).toBe(false);
    emit('active');
    expect(ready()).toBe(false);
    emit('idle');
    expect(ready()).toBe(true);
  });

  it('events received before the hand-off are ignored, an active one included', () => {
    const { state, emit, ready } = setup();
    state.begin(SID, WORKER);
    emit('active', 'idle', 'active');
    state.markHandedOff(SID);
    state.publish(SID);

    emit('idle');

    expect(ready()).toBe(false);
  });

  for (const other of ['asking', 'unknown'] as const) {
    it(`"${other}" counts as active and never as idle`, () => {
      const { emit, prepare, ready } = setup();
      prepare();

      emit(other);
      expect(ready()).toBe(false);
      emit('idle');
      expect(ready()).toBe(true);
    });
  }

  it('events of another worker or session change nothing', () => {
    const { state, emit, prepare, ready } = setup();
    prepare();

    state.onActivity(SID, 'other-worker', 'active');
    emit('idle');
    state.onActivity(SID, 'other-worker', 'idle');
    state.onActivity('other-session', WORKER, 'active');
    emit('idle');

    expect(ready()).toBe(false);
  });

  it('stays ready through later activity', () => {
    const { emit, prepare, ready } = setup();
    prepare();
    emit('active', 'idle', 'active');

    expect(ready()).toBe(true);
  });
});

describe('the entry and its broadcasts', () => {
  it('shows nothing and broadcasts nothing until it is published', () => {
    const { state, counts, broadcasts, emit } = setup();
    state.begin(SID, WORKER);
    state.markHandedOff(SID);
    emit('active', 'idle');
    counts.wakeups = 1;
    state.onCountsChanged(SID);

    expect(state.has(SID)).toBe(false);
    expect(state.read(SID)).toBeNull();
    expect(broadcasts).toEqual([]);

    counts.wakeups = 0;
    state.publish(SID);
    expect(state.has(SID)).toBe(true);
    expect(broadcasts).toEqual([
      { startedAt: STARTED_AT, workerId: WORKER, wakeupCount: 0, runProcessCount: 0, ready: true },
    ]);
  });

  it('broadcasts once when ready changes, and not for an event that changes nothing shown', () => {
    const { broadcasts, emit, prepare } = setup();
    prepare();
    emit('active');
    expect(broadcasts).toHaveLength(1);
    emit('idle');
    expect(broadcasts.map((b) => b?.ready)).toEqual([false, true]);
    emit('active', 'idle');
    expect(broadcasts).toHaveLength(2);
  });

  for (const count of ['wakeups', 'processes'] as const) {
    it(`is not ready while ${count} exist, and says so on each change`, () => {
      const { state, counts, broadcasts, emit, prepare, ready } = setup();
      prepare();
      emit('active', 'idle');
      expect(ready()).toBe(true);

      counts[count] = 2;
      state.onCountsChanged(SID);
      expect(ready()).toBe(false);
      expect(broadcasts.at(-1)).toMatchObject({
        wakeupCount: count === 'wakeups' ? 2 : 0,
        runProcessCount: count === 'processes' ? 2 : 0,
        ready: false,
      });
      const sent = broadcasts.length;
      state.onCountsChanged(SID);
      expect(broadcasts).toHaveLength(sent);

      counts[count] = 0;
      state.onCountsChanged(SID);
      expect(broadcasts.at(-1)?.ready).toBe(true);
    });
  }

  it('remove answers the worker and broadcasts the absence once', () => {
    const { state, broadcasts, prepare } = setup();
    prepare();

    expect(state.remove(SID)).toEqual({ workerId: WORKER });
    expect(state.remove(SID)).toBeNull();

    expect(broadcasts.slice(1)).toEqual([null]);
  });

  it('forget and the removal of an unpublished entry broadcast nothing', () => {
    const { state, broadcasts, prepare } = setup();
    state.begin(SID, WORKER);
    state.remove(SID);
    expect(broadcasts).toEqual([]);

    prepare();
    state.forget(SID);
    expect(state.has(SID)).toBe(false);
    expect(broadcasts).toHaveLength(1);
  });
});

describe('dispose', () => {
  it('stops a running watch, drops the entry and broadcasts nothing', () => {
    jest.useFakeTimers();
    try {
      let timerReads = 0;
      let broadcasts = 0;
      const waiters = new Set<() => void>();
      const worker = {
        pty: {},
        /** Read only when the quiet timer fires. */
        get activityState(): AgentActivityState {
          timerReads += 1;
          return 'idle';
        },
        postInjectionOutputWaiters: waiters,
      };
      const state = new ConversionPrepareState({
        findTerminalWorker: () => worker,
        countWakeups: () => 0,
        countProcesses: () => 0,
        broadcastSession: async () => {
          broadcasts += 1;
        },
        terminalQuietMs: 1_000,
      });
      state.begin(SID, WORKER);
      state.publish(SID);
      state.submitListener(SID)();
      for (const onOutput of waiters) onOutput();
      expect(waiters.size).toBe(1);
      const sent = broadcasts;

      state.dispose();
      jest.advanceTimersByTime(10_000);

      expect(waiters.size).toBe(0);
      expect(timerReads).toBe(0);
      expect(state.has(SID)).toBe(false);
      expect(broadcasts).toBe(sent);
    } finally {
      jest.useRealTimers();
    }
  });
});
