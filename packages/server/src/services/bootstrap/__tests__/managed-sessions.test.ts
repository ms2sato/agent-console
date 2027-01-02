import { describe, expect, it, jest } from 'bun:test';
import { AgentExitRelay, type UnexpectedAgentExit } from '../agent-exit-relay.js';
import { ManagedSessionKeeper } from '../managed-session-keeper.js';
import { ManagedSessions } from '../managed-sessions.js';

const event = (workerId: string, exitCode: number): UnexpectedAgentExit => ({
  sessionId: 's1',
  workerId,
  exit: { typedInitialPrompt: false, exitCode, signal: null, exitedAt: 0, uptimeMs: 0, lastHumanInputAt: null },
});

function keeperRecordingExits(seen: UnexpectedAgentExit[]) {
  const keeper = new ManagedSessionKeeper([], {
    sessions: {
      managedStartState: () => 'startable',
      restoreWorker: async () => ({ success: false, errorCode: 'WORKER_NOT_FOUND', message: '' }),
      sessionExists: async () => true,
    },
    notices: { deliverRestartNotice: async () => ({ ok: true }) },
  });
  keeper.handleExit = (exit) => void seen.push(exit);
  return keeper;
}

describe('ManagedSessions', () => {
  it('holds the latest exit of each worker until the keeper is made, then hands over every exit', () => {
    const managed = new ManagedSessions();
    const seen: UnexpectedAgentExit[] = [];
    managed.relay.push(event('w1', 1));
    managed.relay.push(event('w2', 2));
    managed.relay.push(event('w1', 3));

    managed.start([], () => keeperRecordingExits(seen));
    managed.relay.push(event('w2', 4));

    expect(seen.map((e) => [e.workerId, e.exit.exitCode])).toEqual([
      ['w1', 3],
      ['w2', 2],
      ['w2', 4],
    ]);
    expect(managed.getKeeper()).not.toBeNull();
  });

  it('makes no keeper and keeps nothing when the pass applied no sessions', () => {
    const relay = new AgentExitRelay();
    const managed = new ManagedSessions();
    managed.relay.push(event('w1', 1));
    let made = 0;

    managed.start(null, () => {
      made += 1;
      return keeperRecordingExits([]);
    });
    managed.relay.push(event('w1', 2));

    expect(made).toBe(0);
    expect(managed.getKeeper()).toBeNull();
    expect(managed.relay.heldCount()).toBe(0);
    relay.close();
    relay.push(event('w1', 1));
    expect(relay.heldCount()).toBe(0);
  });

  it('makes no keeper when the server shut down during the pass', () => {
    const managed = new ManagedSessions();
    const seen: UnexpectedAgentExit[] = [];
    managed.relay.push(event('w1', 1));
    managed.stop();

    managed.start([], () => keeperRecordingExits(seen));

    expect(managed.getKeeper()).toBeNull();
    expect(seen).toEqual([]);
  });

  it.each([
    ['startable', 1],
    ['running', 0],
  ] as const)('an exit from during the pass is handled by the normal rules (worker %s: %i starts)', async (state, starts) => {
    jest.useFakeTimers();
    try {
      const managed = new ManagedSessions();
      let started = 0;
      managed.relay.push(event('w1', 1));
      managed.start([{ key: 'watch', sessionId: 's1' }], (records) => {
        return new ManagedSessionKeeper(records, {
          sessions: {
            managedStartState: () => state,
            restoreWorker: async () => {
              started += 1;
              return { success: true, worker: { type: 'agent' }, wasRestored: true, initialPromptAttached: false };
            },
            sessionExists: async () => true,
          },
          notices: { deliverRestartNotice: async () => ({ ok: true }) },
        });
      });

      jest.advanceTimersByTime(5000);
      await managed.getKeeper()!.whenIdle();

      expect(started).toBe(starts);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a record of an entry that has no session, which manages no session', () => {
    const managed = new ManagedSessions();
    managed.start([{ key: 'watch' }], (records) => {
      return new ManagedSessionKeeper(records, {
        sessions: {
          managedStartState: () => 'startable',
          restoreWorker: async () => ({ success: false, errorCode: 'WORKER_NOT_FOUND', message: '' }),
          sessionExists: async () => true,
        },
        notices: { deliverRestartNotice: async () => ({ ok: true }) },
      });
    });

    expect(managed.getKeeper()!.record('watch')).toMatchObject({ key: 'watch', gone: true });
    expect(managed.getKeeper()!.isManagedSession('s1')).toBe(false);
  });

  it('stops the keeper', () => {
    const managed = new ManagedSessions();
    let stopped = false;
    managed.start([], () => {
      const keeper = keeperRecordingExits([]);
      keeper.stop = () => void (stopped = true);
      return keeper;
    });

    managed.stop();

    expect(stopped).toBe(true);
  });
});
