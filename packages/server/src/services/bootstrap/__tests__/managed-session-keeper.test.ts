import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { ServerStoppingError, SessionDeletingError, SessionPausingError } from '../../../lib/errors.js';
import type { WorkerNotificationResult } from '../../session-manager.js';
import type { RestoreWorkerResult } from '../../session-manager.js';
import type { AgentExit } from '../../worker-manager.js';
import {
  ManagedSessionKeeper,
  type KeeperTrouble,
  type ManagedSessionRecord,
  type ManagedStartState,
} from '../managed-session-keeper.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NOW = 1_000_000_000;

const exit = (over: Partial<AgentExit> = {}): AgentExit => ({
  typedInitialPrompt: false,
  exitCode: 137,
  signal: 'SIGKILL',
  exitedAt: NOW,
  uptimeMs: MINUTE,
  lastHumanInputAt: null,
  ...over,
});

const restored = (over: Partial<Extract<RestoreWorkerResult, { success: true }>> = {}): RestoreWorkerResult => ({
  success: true,
  worker: { type: 'agent' },
  wasRestored: true,
  initialPromptAttached: false,
  ...over,
});

interface Line {
  level: 'info' | 'warn' | 'debug';
  fields: Record<string, unknown>;
}

function harness(records: ManagedSessionRecord[] = [{ key: 'watch', sessionId: 's1' }]) {
  const lines: Line[] = [];
  const restores: string[] = [];
  const notices: { args: unknown[]; onSubmitted: () => void }[] = [];
  const world = {
    state: 'startable' as ManagedStartState,
    exists: true,
    existsReads: 0,
    restore: async (): Promise<RestoreWorkerResult> => restored(),
    notice: async (): Promise<WorkerNotificationResult> => ({ ok: true }),
  };
  const record = (level: Line['level']) => (fields: unknown) => void lines.push({ level, fields: fields as Line['fields'] });
  const keeper = new ManagedSessionKeeper(records, {
    sessions: {
      managedStartState: () => world.state,
      restoreWorker: (sessionId, workerId) => {
        restores.push(`${sessionId}/${workerId}`);
        return world.restore();
      },
      sessionExists: async () => {
        world.existsReads += 1;
        return world.exists;
      },
    },
    notices: {
      deliverRestartNotice: (sessionId, workerId, key, prompt, cause, onSubmitted) => {
        notices.push({ args: [sessionId, workerId, key, prompt, cause], onSubmitted: onSubmitted ?? (() => {}) });
        return world.notice();
      },
    },
    logger: { info: record('info'), warn: record('warn'), debug: record('debug') },
  });
  const die = (over: Partial<AgentExit> = {}, workerId = 'w1', sessionId = 's1') =>
    keeper.handleExit({ sessionId, workerId, exit: exit(over) });
  /** Advance the clock and let the queued work run. */
  const pass = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    await keeper.whenIdle();
  };
  const events = (name: string) => lines.filter((line) => line.fields.event === name).map((line) => line.fields);
  return { keeper, world, lines, restores, notices, die, pass, events };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('ManagedSessionKeeper: what is started again', () => {
  it('starts an ended agent after the first delay and logs ids, attempt and exit code only', async () => {
    const h = harness([{ key: 'watch', sessionId: 's1', onRestart: 'PROMPT TEXT' }]);
    h.die();
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'restoring' });
    await h.pass(5 * SECOND - 1);
    expect(h.restores).toEqual([]);
    await h.pass(1);
    expect(h.restores).toEqual(['s1/w1']);
    expect(h.events('agent_worker_relaunched')).toEqual([
      { event: 'agent_worker_relaunched', key: 'watch', sessionId: 's1', workerId: 'w1', attempt: 1, exitCode: 137 },
    ]);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'ok' });
    expect(JSON.stringify(h.lines)).not.toContain('PROMPT TEXT');
  });

  it('starts an agent that exited with code 0 when nobody typed', async () => {
    const h = harness();
    h.die({ exitCode: 0, signal: null });
    await h.pass(5 * SECOND);
    expect(h.restores).toHaveLength(1);
  });

  it.each([
    [29 * SECOND, 0],
    [30 * SECOND, 0],
    [31 * SECOND, 1],
  ])('a person typed %i ms before the exit: %i starts', async (before, starts) => {
    const h = harness();
    h.die({ lastHumanInputAt: NOW - before });
    await h.pass(10 * MINUTE);
    expect(h.restores).toHaveLength(starts);
    expect(h.lines.filter((line) => line.level !== 'info')).toEqual([]);
  });

  it('says that an exit was left alone because a person had just typed', async () => {
    const h = harness();
    h.die({ exitCode: 0, lastHumanInputAt: NOW - SECOND });
    expect(h.lines).toEqual([
      {
        level: 'info',
        fields: {
          event: 'agent_worker_relaunch_skipped',
          key: 'watch',
          sessionId: 's1',
          workerId: 'w1',
          exitCode: 0,
          reason: 'recent-input',
        },
      },
    ]);
  });

  it.each([126, 127])('gives up at once on exit code %i', async (exitCode) => {
    const h = harness();
    h.die({ exitCode });
    await h.pass(10 * MINUTE);
    expect(h.restores).toEqual([]);
    expect(h.events('agent_worker_relaunch_gave_up')).toEqual([
      { event: 'agent_worker_relaunch_gave_up', key: 'watch', sessionId: 's1', workerId: 'w1', attempts: 0, exitCode, reason: 'cannot-run' },
    ]);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'gave-up', reason: 'cannot-run' });
  });

  it('touches no session without a record', async () => {
    const h = harness();
    h.die({}, 'w1', 'hand-made');
    const empty = harness([]);
    empty.die();
    await h.pass(10 * MINUTE);
    await empty.pass(10 * MINUTE);
    expect([...h.restores, ...empty.restores]).toEqual([]);
    expect([...h.lines, ...empty.lines]).toEqual([]);
  });

  it('makes one start for two exits in the same tick', async () => {
    const h = harness();
    h.die();
    h.die();
    await h.pass(10 * MINUTE);
    expect(h.restores).toHaveLength(1);
  });
});

describe('ManagedSessionKeeper: which sessions are managed', () => {
  it('answers true for a recorded session, also while paused or after a stop, and false once it is deleted', () => {
    const { keeper } = harness();
    expect(keeper.isManagedSession('s1')).toBe(true);
    expect(keeper.isManagedSession('unknown')).toBe(false);

    keeper.pauseSession('s1');
    keeper.stop();
    expect(keeper.isManagedSession('s1')).toBe(true);

    keeper.forgetSession('s1');
    expect(keeper.isManagedSession('s1')).toBe(false);
  });
});

describe('ManagedSessionKeeper: the limit', () => {
  async function threeStarts(h: ReturnType<typeof harness>) {
    for (const delay of [5 * SECOND, 30 * SECOND, 2 * MINUTE]) {
      const before = h.restores.length;
      h.die();
      await h.pass(delay - 1);
      expect(h.restores).toHaveLength(before);
      await h.pass(1);
      expect(h.restores).toHaveLength(before + 1);
    }
  }

  it('waits 5 s, 30 s and 2 min, gives up on the fourth exit once, then reports each later exit', async () => {
    const h = harness();
    await threeStarts(h);
    h.die();
    await h.pass(10 * MINUTE);
    expect(h.restores).toHaveLength(3);
    expect(h.events('agent_worker_relaunch_gave_up')).toEqual([
      { event: 'agent_worker_relaunch_gave_up', key: 'watch', sessionId: 's1', workerId: 'w1', attempts: 3, exitCode: 137, reason: 'limit' },
    ]);
    h.die({ exitCode: 1 });
    await h.pass(10 * MINUTE);
    expect(h.events('agent_worker_relaunch_gave_up')).toHaveLength(1);
    expect(h.events('agent_worker_relaunch_still_given_up')).toEqual([
      { event: 'agent_worker_relaunch_still_given_up', key: 'watch', sessionId: 's1', workerId: 'w1', exitCode: 1 },
    ]);
  });

  it('reports a person ending an agent of a given-up series as recent input', async () => {
    const h = harness();
    await threeStarts(h);
    h.die();
    h.die({ lastHumanInputAt: NOW - SECOND });
    expect(h.events('agent_worker_relaunch_skipped')).toHaveLength(1);
    expect(h.events('agent_worker_relaunch_still_given_up')).toEqual([]);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'gave-up', reason: 'limit' });
  });

  it.each([
    [10 * MINUTE - 1, 3, { state: 'gave-up', reason: 'limit' }],
    [10 * MINUTE, 4, { state: 'ok' }],
  ] as const)('after giving up, an exit after %i ms up: %i starts in all', async (uptimeMs, starts, state) => {
    const h = harness();
    await threeStarts(h);
    h.die();
    h.die({ uptimeMs });
    await h.pass(5 * SECOND);
    expect(h.restores).toHaveLength(starts);
    expect(h.keeper.getEntryState('s1')).toEqual(state);
    if (starts === 4) expect(h.events('agent_worker_relaunched').at(-1)).toMatchObject({ attempt: 1 });
  });

  it.each([
    [9 * MINUTE + 59 * SECOND, 2],
    [10 * MINUTE, 1],
  ])('an agent that was up %i ms: the next start is attempt %i', async (uptimeMs, attempt) => {
    const h = harness();
    h.die();
    await h.pass(5 * SECOND);
    h.die({ uptimeMs });
    await h.pass(30 * SECOND);
    expect(h.events('agent_worker_relaunched').at(-1)).toMatchObject({ attempt });
  });

  it('counts two workers of one session apart', async () => {
    const h = harness();
    h.die();
    await h.pass(5 * SECOND);
    h.die({}, 'w2');
    await h.pass(5 * SECOND);
    expect(h.events('agent_worker_relaunched').map((line) => [line.workerId, line.attempt])).toEqual([
      ['w1', 1],
      ['w2', 1],
    ]);
  });

  it.each([
    ['a failed result', async (): Promise<RestoreWorkerResult> => ({ success: false, errorCode: 'ACTIVATION_FAILED', message: 'MESSAGE TEXT' })],
    ['a throw', async (): Promise<RestoreWorkerResult> => Promise.reject(new Error('MESSAGE TEXT'))],
  ])('schedules the next start itself after %s, and counts it', async (_name, restore) => {
    const h = harness();
    h.world.restore = restore;
    h.die();
    await h.pass(5 * SECOND);
    await h.pass(30 * SECOND);
    await h.pass(2 * MINUTE);
    await h.pass(10 * MINUTE);
    expect(h.restores).toHaveLength(3);
    expect(h.events('agent_worker_relaunch_gave_up')).toEqual([expect.objectContaining({ attempts: 3, reason: 'limit' })]);
    expect(h.events('agent_worker_relaunched')).toEqual([]);
    expect(JSON.stringify(h.lines)).not.toContain('MESSAGE TEXT');
  });

  it.each([
    ['nothing to restore', () => restored({ wasRestored: false })],
    ['a worker that is gone', (): RestoreWorkerResult => ({ success: false, errorCode: 'WORKER_NOT_FOUND', message: 'gone' })],
    ['a deleted session', (): RestoreWorkerResult => ({ success: false, errorCode: 'SESSION_DELETED', message: 'gone' })],
  ])('ends the series on %s: no line, no notice, no further start', async (_name, result) => {
    const h = harness([{ key: 'watch', sessionId: 's1', onRestart: 'go on' }]);
    h.world.restore = async () => result();
    h.die();
    await h.pass(10 * MINUTE);
    expect(h.restores).toHaveLength(1);
    expect(h.lines).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('starts counting again after a worker was found with a terminal', async () => {
    const h = harness();
    h.die();
    await h.pass(5 * SECOND);
    h.die();
    h.world.state = 'running';
    await h.pass(30 * SECOND);
    h.world.state = 'startable';
    h.die();
    await h.pass(5 * SECOND);
    expect(h.events('agent_worker_relaunched').map((line) => line.attempt)).toEqual([1, 1]);
  });
});

describe('ManagedSessionKeeper: what holds a session', () => {
  it('tries again after the same delay, without counting, while the session may not be touched', async () => {
    const h = harness();
    h.world.state = 'not-now';
    h.die();
    for (let i = 0; i < 5; i += 1) await h.pass(5 * SECOND);
    expect(h.restores).toEqual([]);
    h.world.state = 'startable';
    await h.pass(5 * SECOND);
    expect(h.events('agent_worker_relaunched')).toEqual([expect.objectContaining({ attempt: 1 })]);
    expect(h.lines).toHaveLength(1);
  });

  it.each([SessionPausingError, SessionDeletingError, ServerStoppingError])('does not count %p and logs no error', async (ErrorClass) => {
    const h = harness();
    h.world.restore = async () => Promise.reject(new ErrorClass('s1'));
    h.die();
    await h.pass(5 * SECOND);
    expect(h.lines).toEqual([]);
    h.world.restore = async () => restored();
    await h.pass(5 * SECOND);
    expect(h.events('agent_worker_relaunched')).toEqual([expect.objectContaining({ attempt: 1 })]);
  });

  describe('a start set aside by a pause', () => {
    /** One start made, the next one waiting, then the pause's suspend. */
    async function suspended() {
      const h = harness();
      h.die();
      await h.pass(5 * SECOND);
      h.die();
      h.keeper.pauseSession('s1');
      await h.pass(10 * MINUTE);
      expect(h.restores).toHaveLength(1);
      return h;
    }
    const attempts = (h: ReturnType<typeof harness>) => h.events('agent_worker_relaunched').map((line) => line.attempt);

    it('is made after the series delay when the pause failed, and the attempt number continues', async () => {
      const h = await suspended();
      h.keeper.resumeSession('s1');
      await h.pass(30 * SECOND - 1);
      expect(h.restores).toHaveLength(1);
      await h.pass(1);
      expect(attempts(h)).toEqual([1, 2]);
      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);
      expect(h.restores).toHaveLength(2);
    });

    it('is made again when it was running at the suspend', async () => {
      const h = harness();
      const held = Promise.withResolvers<RestoreWorkerResult>();
      h.world.restore = () => held.promise;
      h.die();
      jest.advanceTimersByTime(5 * SECOND);
      await Promise.resolve();
      h.keeper.pauseSession('s1');
      held.resolve({ success: false, errorCode: 'ACTIVATION_FAILED', message: '' });
      await h.keeper.whenIdle();
      h.world.restore = async () => restored();
      h.keeper.resumeSession('s1');
      await h.pass(5 * SECOND);
      expect(attempts(h)).toEqual([1]);
    });

    it('is not made when the worker has a terminal at the resume, and nothing is logged', async () => {
      const h = await suspended();
      const lines = h.lines.length;
      h.world.state = 'running';
      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);
      expect(h.restores).toHaveLength(1);
      expect(h.lines).toHaveLength(lines);
    });

    it('is kept through a second suspend', async () => {
      const h = await suspended();
      h.keeper.pauseSession('s1');
      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);
      expect(attempts(h)).toEqual([1, 2]);
    });

    it('is nothing when the start was already made and only its notice was still being delivered', async () => {
      const h = harness([{ key: 'watch', sessionId: 's1', onRestart: 'go on' }]);
      h.die();
      await h.pass(5 * SECOND);
      h.die();
      await h.pass(30 * SECOND);
      h.die();
      const held = Promise.withResolvers<WorkerNotificationResult>();
      h.world.notice = () => held.promise;
      jest.advanceTimersByTime(2 * MINUTE);
      while (h.notices.length < 3) await Promise.resolve();
      h.keeper.pauseSession('s1');
      held.resolve({ ok: true });
      await h.keeper.whenIdle();
      const lines = h.lines.length;

      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);

      expect(h.lines).toHaveLength(lines);
      expect(h.keeper.getEntryState('s1')).toEqual({ state: 'ok' });
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['deletion', (keeper: ManagedSessionKeeper) => keeper.forgetSession('s1')],
      ['shutdown', (keeper: ManagedSessionKeeper) => keeper.stop()],
    ])('is dropped by a %s', async (_name, drop) => {
      const h = await suspended();
      drop(h.keeper);
      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);
      expect(h.restores).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('is replaced by a later exit', async () => {
      const h = await suspended();
      h.die({ exitCode: 1 });
      h.keeper.resumeSession('s1');
      await h.pass(10 * MINUTE);
      expect(h.restores).toHaveLength(2);
      expect(h.events('agent_worker_relaunched').at(-1)).toMatchObject({ exitCode: 1, attempt: 2 });
    });
  });

  describe('the count across a pause', () => {
    const attempts = (h: ReturnType<typeof harness>) => h.events('agent_worker_relaunched').map((line) => line.attempt);
    const failed: RestoreWorkerResult = { success: false, errorCode: 'ACTIVATION_FAILED', message: '' };

    it('keeps the failed starts of an exit that is judged again at the resume', async () => {
      const h = harness();
      h.world.restore = async () => failed;
      h.die({ uptimeMs: 10 * MINUTE });
      await h.pass(5 * SECOND);
      await h.pass(30 * SECOND);
      h.keeper.pauseSession('s1');
      h.keeper.resumeSession('s1');
      h.world.restore = async () => restored();
      await h.pass(2 * MINUTE);

      expect(h.restores).toHaveLength(3);
      expect(attempts(h)).toEqual([3]);
    });

    it('allows exactly two more starts after one failed start, a pause and a resume', async () => {
      const h = harness();
      h.world.restore = async () => failed;
      h.die({ uptimeMs: 10 * MINUTE });
      await h.pass(5 * SECOND);
      h.keeper.pauseSession('s1');
      h.keeper.resumeSession('s1');
      for (let i = 0; i < 10; i += 1) await h.pass(2 * MINUTE);

      expect(h.restores).toHaveLength(3);
      expect(h.events('agent_worker_relaunch_gave_up')).toEqual([expect.objectContaining({ attempts: 3 })]);
    });

    /** One start made, the next one in flight, and a long-lived exit waiting behind it. */
    async function stableExitBehindAStart() {
      const h = harness();
      h.die();
      await h.pass(5 * SECOND);
      const held = Promise.withResolvers<RestoreWorkerResult>();
      h.world.restore = () => held.promise;
      h.die();
      jest.advanceTimersByTime(30 * SECOND);
      await Promise.resolve();
      h.die({ uptimeMs: 10 * MINUTE });
      const settle = async (result: RestoreWorkerResult) => {
        held.resolve(result);
        await h.keeper.whenIdle();
        h.world.restore = async () => restored();
      };
      return { h, settle };
    }

    it('starts a new series for a long-lived exit handled after a start', async () => {
      const { h, settle } = await stableExitBehindAStart();
      await settle(restored());
      await h.pass(5 * SECOND);
      expect(attempts(h)).toEqual([1, 2, 1]);
    });

    it('starts a new series for a long-lived exit that a pause set aside before it was handled', async () => {
      const { h, settle } = await stableExitBehindAStart();
      h.keeper.pauseSession('s1');
      await settle(failed);
      h.keeper.resumeSession('s1');
      await h.pass(5 * SECOND);
      expect(attempts(h)).toEqual([1, 1]);
    });
  });

  it.each([
    ['pause', (keeper: ManagedSessionKeeper) => keeper.pauseSession('s1')],
    ['deletion', (keeper: ManagedSessionKeeper) => keeper.forgetSession('s1')],
    ['shutdown', (keeper: ManagedSessionKeeper) => keeper.stop()],
  ])('a %s cancels the waiting start', async (_name, cancel) => {
    const h = harness();
    h.die();
    cancel(h.keeper);
    await h.pass(10 * MINUTE);
    expect(h.restores).toEqual([]);
  });

  it('keeps the record of a deleted session: nothing above info, and a later exit is ignored', async () => {
    const h = harness();
    h.world.state = 'session-not-loaded';
    h.world.exists = false;
    h.die();
    await h.pass(5 * SECOND);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'restoring' });
    expect(h.keeper.record('watch')).toMatchObject({ sessionId: 's1', gone: true });
    expect(h.lines.map((line) => line.level)).toEqual(['debug']);
    h.die();
    await h.pass(10 * MINUTE);
    expect(h.restores).toEqual([]);
  });

  it('leaves a session that was unloaded without a pause alone: one read, no timer, the count kept', async () => {
    const h = harness();
    h.die();
    await h.pass(5 * SECOND);
    h.die();
    h.world.state = 'session-not-loaded';
    await h.pass(30 * SECOND);
    expect(h.world.existsReads).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'ok' });
    await h.pass(10 * MINUTE);
    expect(h.world.existsReads).toBe(1);
    expect(h.lines.filter((line) => line.level !== 'debug')).toHaveLength(1);

    h.world.state = 'startable';
    h.die();
    await h.pass(30 * SECOND);
    expect(h.events('agent_worker_relaunched').map((line) => line.attempt)).toEqual([1, 2]);
  });

  it('does not report a start that a pause cancelled while it ran', async () => {
    const h = harness([{ key: 'watch', sessionId: 's1', onRestart: 'go on' }]);
    const held = Promise.withResolvers<RestoreWorkerResult>();
    h.world.restore = () => held.promise;
    h.die();
    jest.advanceTimersByTime(5 * SECOND);
    await Promise.resolve();
    h.keeper.pauseSession('s1');
    held.resolve(restored());
    await h.keeper.whenIdle();
    expect(h.lines).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('runs one start at a time, and handles an exit that arrives during a start after it', async () => {
    const h = harness();
    const held = Promise.withResolvers<RestoreWorkerResult>();
    h.world.restore = () => held.promise;
    h.die();
    h.die({}, 'w2');
    jest.advanceTimersByTime(5 * SECOND);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.restores).toEqual(['s1/w1']);
    h.die({ exitCode: 1 });
    h.world.restore = async () => restored();
    held.resolve(restored());
    await h.keeper.whenIdle();
    expect(h.restores).toEqual(['s1/w1', 's1/w2']);
    await h.pass(30 * SECOND);
    expect(h.restores).toEqual(['s1/w1', 's1/w2', 's1/w1']);
  });
});

describe('ManagedSessionKeeper: a queued repair', () => {
  it('is not queued twice for a session, and is no longer current once the session is gone', async () => {
    const h = harness();
    const gate = Promise.withResolvers<void>();
    let merged = 0;
    h.keeper.enqueue('s1', () => gate.promise);
    h.keeper.enqueue('s1', async () => void (merged += 1));
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'restoring' });
    gate.resolve();
    await h.keeper.whenIdle();
    expect(merged).toBe(0);

    const dropped = Promise.withResolvers<void>();
    const seen: boolean[] = [];
    h.keeper.enqueue('s1', async (current) => {
      seen.push(current());
      await dropped.promise;
      seen.push(current());
    });
    await Promise.resolve();
    h.keeper.forgetSession('s1');
    dropped.resolve();
    await h.keeper.whenIdle();
    expect(seen).toEqual([true, false]);
  });
});

describe('ManagedSessionKeeper: the restart instruction', () => {
  const record = [{ key: 'watch', sessionId: 's1', onRestart: 'PROMPT TEXT' }];
  const outcomes = (h: ReturnType<typeof harness>) => h.events('agent_worker_restart_notice').map((line) => line.outcome);

  async function relaunch(h: ReturnType<typeof harness>) {
    h.die();
    await h.pass(5 * SECOND);
  }

  it('is sent after a start, with the cause of a relaunch', async () => {
    const h = harness(record);
    await relaunch(h);
    expect(h.notices.map((notice) => notice.args)).toEqual([['s1', 'w1', 'watch', 'PROMPT TEXT', 'agent-relaunch']]);
    expect(h.events('agent_worker_restart_notice')).toEqual([
      { event: 'agent_worker_restart_notice', key: 'watch', sessionId: 's1', workerId: 'w1', outcome: 'sent' },
    ]);
  });

  it('is logged as queued and later as sent when it is typed', async () => {
    const h = harness(record);
    h.world.notice = async () => ({ ok: true, queued: true });
    await relaunch(h);
    expect(outcomes(h)).toEqual(['queued']);
    h.notices[0]!.onSubmitted();
    expect(outcomes(h)).toEqual(['queued', 'sent']);
  });

  it('keeps that order when it is typed before the delivery call returns', async () => {
    const h = harness(record);
    h.world.notice = async () => {
      h.notices[0]!.onSubmitted();
      return { ok: true, queued: true };
    };
    await relaunch(h);
    expect(outcomes(h)).toEqual(['queued', 'sent']);
  });

  it('is skipped when this start attached the initial prompt', async () => {
    const h = harness(record);
    h.world.restore = async () => restored({ initialPromptAttached: true });
    await relaunch(h);
    expect(h.notices).toEqual([]);
    expect(outcomes(h)).toEqual(['skipped']);
  });

  it.each([
    ['refused', async (): Promise<WorkerNotificationResult> => ({ ok: false, reason: 'not-found', error: 'no worker' })],
    ['failed', async (): Promise<WorkerNotificationResult> => Promise.reject(new Error('boom'))],
  ])('is warned about when it is %s', async (_name, notice) => {
    const h = harness(record);
    h.world.notice = notice;
    await relaunch(h);
    expect(outcomes(h)).toEqual(['failed']);
    expect(h.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it.each([undefined, '', '  '])('nothing is sent or logged for %p', async (onRestart) => {
    const h = harness([{ key: 'watch', sessionId: 's1', onRestart }]);
    await relaunch(h);
    expect(h.notices).toEqual([]);
    expect(outcomes(h)).toEqual([]);
  });
});

describe('ManagedSessionKeeper: reporting a trouble', () => {
  /** End the agent until the series is given up: three starts and one more end. */
  async function exhaust(h: ReturnType<typeof harness>, workerId = 'w1') {
    for (let n = 0; n < 3; n += 1) {
      h.die({}, workerId);
      await h.pass(2 * MINUTE);
    }
    h.die({}, workerId);
  }

  function listening(records?: Parameters<typeof harness>[0]) {
    const h = harness(records);
    const troubles: KeeperTrouble[] = [];
    h.keeper.onTrouble((trouble) => void troubles.push(trouble));
    return { ...h, troubles };
  }

  it('reports agent-down once, when the limit is reached and not for later exits', async () => {
    const h = listening();
    await exhaust(h);
    h.die();

    expect(h.troubles).toEqual([{ kind: 'agent-down', key: 'watch', sessionId: 's1', workerId: 'w1', reason: 'limit' }]);
  });

  it('reports a command that cannot run', () => {
    const h = listening();
    h.die({ exitCode: 127 });

    expect(h.troubles).toEqual([{ kind: 'agent-down', key: 'watch', sessionId: 's1', workerId: 'w1', reason: 'cannot-run' }]);
  });

  // Mutation: reporting every give-up fails this one.
  it('reports two given-up workers of one entry once, naming the first', () => {
    const h = listening();
    h.die({ exitCode: 127 }, 'w1');
    h.die({ exitCode: 127 }, 'w2');

    expect(h.troubles).toEqual([{ kind: 'agent-down', key: 'watch', sessionId: 's1', workerId: 'w1', reason: 'cannot-run' }]);
  });

  it('reports again once the series has started over', () => {
    const h = listening();
    h.die({ exitCode: 127 });
    h.die({ exitCode: 127, uptimeMs: 10 * MINUTE });

    expect(h.troubles).toHaveLength(2);
  });

  it.each([
    ['throws', () => { throw new TypeError('no'); }],
    ['rejects', async () => { throw new TypeError('no'); }],
  ])('a listener that %s changes nothing of the give-up', async (_how, listener) => {
    const h = harness();
    h.keeper.onTrouble(listener);
    await exhaust(h);
    await h.pass(2 * MINUTE);

    expect(h.restores).toHaveLength(3);
    expect(h.keeper.getEntryState('s1')).toEqual({ state: 'gave-up', reason: 'limit' });
    expect(h.events('agent_worker_relaunch_gave_up')).toHaveLength(1);
  });

  it('reports a start-up question of a declared session only', () => {
    const h = listening();
    h.keeper.reportStartupQuestion('hand-made', 'w1');
    expect(h.troubles).toEqual([]);

    h.keeper.reportStartupQuestion('s1', 'w1');
    expect(h.troubles).toEqual([{ kind: 'startup-question', key: 'watch', sessionId: 's1', workerId: 'w1' }]);
  });

  it('reports the links the start-up pass could not write when the listener is attached', () => {
    const h = listening([
      { key: 'watch', sessionId: 's1' },
      { key: 'helper', sessionId: 's2', unlinkedParentSessionId: 's1' } as never,
    ]);

    expect(h.troubles).toEqual([{ kind: 'child-link', key: 'helper', sessionId: 's2', parentSessionId: 's1' }]);
    expect(h.keeper.record('helper')?.parentLinkNotUpdated).toBe(true);
  });

  it('hands a resume that was given up to the listener', () => {
    const h = listening();
    h.keeper.report({ kind: 'session-not-resumed', key: 'watch', sessionId: 's1' });

    expect(h.troubles).toEqual([{ kind: 'session-not-resumed', key: 'watch', sessionId: 's1' }]);
  });

  it('hands both outcomes of a lost folder to the listener', () => {
    const h = listening();
    const created = { kind: 'folder-recreated', key: 'watch', sessionId: 's1', setUpFailed: false } as const;
    const refused = {
      kind: 'folder-not-recreated',
      key: 'watch',
      sessionId: 's1',
      reason: 'branch-gone',
      pausedByServer: false,
    } as const;
    h.keeper.report(created);
    h.keeper.report(refused);

    expect(h.troubles).toEqual([created, refused]);
  });

  it('reports nothing once stopped', () => {
    const h = listening();
    h.keeper.stop();
    h.keeper.report({ kind: 'session-still-missing', key: 'watch' });

    expect(h.troubles).toEqual([]);
  });
});
