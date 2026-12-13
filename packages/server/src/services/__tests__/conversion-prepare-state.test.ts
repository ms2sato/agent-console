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
  const running = { value: true };
  const state: ConversionPrepareState = new ConversionPrepareState({
    isEmbeddedWorkerRunning: () => running.value,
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
    state.handOffListener(SID)();
    state.publish(SID);
  };
  const ready = () => state.read(SID)?.ready;
  return { state, counts, running, broadcasts, emit, prepare, ready };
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
    state.handOffListener(SID)();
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
    state.handOffListener(SID)();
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

describe('an entry that is ending', () => {
  it('is not shown from then on, keeps naming its worker, and is broadcast only when removed', () => {
    const { state, broadcasts, prepare } = setup();
    prepare();

    state.markEnding(SID);

    expect(state.read(SID)).toBeNull();
    expect(state.recipient(SID)).toBe(WORKER);
    expect(state.awaitsReply(SID, WORKER)).toBe(false);
    expect(broadcasts).toHaveLength(1);
    expect(state.remove(SID)).toEqual({ workerId: WORKER });
    expect(broadcasts.slice(1)).toEqual([null]);
  });
});

describe('whether the entry still waits for a reply', () => {
  it('does only while published, for its own worker, and not replied', () => {
    const { state, emit } = setup();
    expect(state.awaitsReply(SID, WORKER)).toBe(false);
    state.begin(SID, WORKER);
    state.handOffListener(SID)();
    expect(state.awaitsReply(SID, WORKER)).toBe(false);
    state.publish(SID);
    expect(state.awaitsReply(SID, WORKER)).toBe(true);
    expect(state.awaitsReply(SID, 'other-worker')).toBe(false);
    emit('active', 'idle');
    expect(state.awaitsReply(SID, WORKER)).toBe(false);
  });
});

describe('the idle an embedded process reports as it goes away', () => {
  it('is not a reply, and counting starts again at the next hand-off', () => {
    const { state, running, emit, prepare, ready } = setup();
    prepare();
    emit('active');

    running.value = false;
    emit('idle');
    expect(ready()).toBe(false);

    running.value = true;
    emit('active', 'idle');
    expect(ready()).toBe(false);
    state.handOffListener(SID)();
    emit('idle');
    expect(ready()).toBe(false);
    emit('active', 'idle');
    expect(ready()).toBe(true);
  });

  it('leaves a worker that had replied ready', () => {
    const { running, emit, prepare, ready } = setup();
    prepare();
    emit('active', 'idle');

    running.value = false;
    emit('idle');

    expect(ready()).toBe(true);
  });
});

describe('workerEnded', () => {
  it('removes a published entry of that worker and broadcasts its absence once, telling nobody twice', () => {
    const { state, broadcasts, prepare } = setup();
    prepare();

    state.workerEnded(SID, WORKER);
    state.workerEnded(SID, WORKER);

    expect(state.has(SID)).toBe(false);
    expect(state.read(SID)).toBeNull();
    expect(broadcasts.slice(1)).toEqual([null]);
  });

  it('removes an unpublished entry without a broadcast, and the send still in flight finds nothing', () => {
    const { state, broadcasts, emit } = setup();
    state.begin(SID, WORKER);
    const onSubmitted = state.submitListener(SID);

    state.workerEnded(SID, WORKER);
    state.handOffListener(SID)();
    emit('active', 'idle');
    onSubmitted();
    state.publish(SID);

    // What the failed send does next.
    expect(state.remove(SID)).toBeNull();
    expect(state.read(SID)).toBeNull();
    expect(broadcasts).toEqual([]);
  });

  it('keeps the entry of another worker or session', () => {
    const { state, broadcasts, prepare } = setup();
    prepare();

    state.workerEnded(SID, 'other-worker');
    state.workerEnded('other-session', WORKER);

    expect(state.read(SID)).toMatchObject({ workerId: WORKER });
    expect(broadcasts).toHaveLength(1);
  });

  it('stops a running watch of the terminal', () => {
    jest.useFakeTimers();
    try {
      let timerReads = 0;
      const broadcasts: unknown[] = [];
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
      const state: ConversionPrepareState = new ConversionPrepareState({
        isEmbeddedWorkerRunning: () => true,
        findTerminalWorker: () => worker,
        countWakeups: () => 0,
        countProcesses: () => 0,
        broadcastSession: async () => {
          broadcasts.push(state.read(SID));
        },
        terminalQuietMs: 1_000,
      });
      state.begin(SID, WORKER);
      state.publish(SID);
      state.submitListener(SID)();
      for (const onOutput of waiters) onOutput();
      expect(waiters.size).toBe(1);

      state.workerEnded(SID, WORKER);
      jest.advanceTimersByTime(10_000);

      expect(waiters.size).toBe(0);
      expect(timerReads).toBe(0);
      expect(broadcasts.slice(1)).toEqual([null]);
    } finally {
      jest.useRealTimers();
    }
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
        isEmbeddedWorkerRunning: () => true,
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
