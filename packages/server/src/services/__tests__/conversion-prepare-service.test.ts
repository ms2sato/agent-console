/**
 * Sibling test for `ConversionPrepareService`, over the real prepare state and a
 * fake delivery. The conversion's refusals and authorization are tested with the
 * conversion service; the route, lock and wire with the integration test.
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { ConversionPrepareService, type ConversionPrepareServiceDeps } from '../conversion-prepare-service.js';
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import {
  CONVERSION_CANCELLED_MESSAGE,
  CONVERSION_PREPARE_MESSAGE,
  CONVERSION_REMINDER_MESSAGE,
} from '../conversion-prompts.js';
import { ConversionPrepareFailedError, ForbiddenError, SessionConversionConflictError, ValidationError, SessionAlreadySharedError } from '../../lib/errors.js';
import { rootLogger } from '../../lib/logger.js';

const SID = 'session-1';
const CALLER = { id: 'user-1', username: 'alice' };

type Delivery = 'ok' | 'throw' | 'hang';

function setup(overrides: Partial<ConversionPrepareServiceDeps> = {}) {
  const broadcast = { calls: 0 };
  const running = { value: true };
  const state = new ConversionPrepareState({
    isEmbeddedWorkerServing: () => running.value,
    findTerminalWorker: () => null,
    countWakeups: () => 0,
    countProcesses: () => 0,
    broadcastSession: async () => {
      broadcast.calls += 1;
    },
  });
  const sent: Array<{ workerId: string; content: string; requireRunning: boolean }> = [];
  const locks = new Set<string>();
  const control = {
    delivery: 'ok' as Delivery,
    live: true,
    recipient: 'worker-1' as string | null,
    discarded: 0,
    /** When set, a delivery settles only once it resolves. */
    gate: undefined as Promise<void> | undefined,
    /** The worker stores its notifications (held, or being restarted). */
    held: false,
    /** Entries visible at the moment a message was handed to delivery. */
    visibleAtHandOff: [] as boolean[],
  };
  const service = new ConversionPrepareService({
    state,
    conversion: {
      checkPreparable: async () => ({ recipientWorkerId: control.recipient }),
      authorizeOwner: async () => ({ id: SID, type: 'worktree', locationPath: '/wt' }),
    },
    isSessionLive: () => control.live,
    holds: { storesNotifications: () => control.held },
    acquireLifecycleLock: (id) => {
      if (locks.has(id)) return false;
      locks.add(id);
      return true;
    },
    releaseLifecycleLock: (id) => {
      locks.delete(id);
    },
    sendAgentMessage: (_sessionId, workerId, content, { requireRunning, onHandOff }) => {
      sent.push({ workerId, content, requireRunning });
      const deliver = async (): Promise<void> => {
        await control.gate;
        onHandOff?.();
        control.visibleAtHandOff.push(state.has(SID));
        if (control.delivery === 'throw') throw new Error('the PTY is not active');
        if (control.delivery === 'hang') await new Promise(() => {});
      };
      return {
        stored: deliver(),
        discard: async () => {
          control.discarded += 1;
        },
      };
    },
    timeouts: { deliveryMs: 20 },
    ...overrides,
  });
  return { service, state, sent, locks, control, broadcast, running };
}

describe('prepare', () => {
  it('asks the recipient to prepare and publishes the entry only after the delivery', async () => {
    const { service, sent, locks, control, broadcast } = setup();

    const result = await service.prepare(SID, CALLER);

    expect(sent).toEqual([{ workerId: 'worker-1', content: CONVERSION_PREPARE_MESSAGE, requireRunning: true }]);
    expect(result.prepareForConversion).toMatchObject({ workerId: 'worker-1', ready: false });
    expect(control.visibleAtHandOff).toEqual([false]);
    expect(broadcast.calls).toBe(1);
    expect(locks.size).toBe(0);
  });

  it('counts the events from the hand-off on', async () => {
    const { service, state, control } = setup();
    let release!: () => void;
    control.gate = new Promise((resolve) => (release = resolve));
    const run = service.prepare(SID, CALLER);
    await Bun.sleep(0);
    state.onActivity(SID, 'worker-1', 'active'); // before the hand-off
    release();
    await run;

    state.onActivity(SID, 'worker-1', 'idle');
    expect(state.read(SID)?.ready).toBe(false);
  });

  describe('what changed between the first check and the lock', () => {
    /** The first check passes for `worker-1`; `second` answers the one made under the lock. */
    function changingSetup(second: () => { recipientWorkerId: string | null }) {
      let checks = 0;
      return setup({
        conversion: {
          checkPreparable: async () => (++checks === 1 ? { recipientWorkerId: 'worker-1' } : second()),
          authorizeOwner: async () => ({ id: SID, type: 'worktree', locationPath: '/wt' }),
        },
      });
    }

    it('refuses a session converted in between, sends nothing and releases the lock', async () => {
      const { service, state, sent, locks } = changingSetup(() => {
        throw new SessionAlreadySharedError(SID);
      });

      await expect(service.prepare(SID, CALLER)).rejects.toBeInstanceOf(SessionAlreadySharedError);

      expect(sent).toEqual([]);
      expect(state.has(SID)).toBe(false);
      expect(locks.size).toBe(0);
    });

    it('asks the recipient read under the lock', async () => {
      const { service, sent } = changingSetup(() => ({ recipientWorkerId: 'worker-2' }));

      await service.prepare(SID, CALLER);

      expect(sent.map((message) => message.workerId)).toEqual(['worker-2']);
    });
  });

  it('a second call changes nothing and sends nothing', async () => {
    const { service, sent, broadcast } = setup();
    const first = await service.prepare(SID, CALLER);

    expect(await service.prepare(SID, CALLER)).toEqual(first);
    expect(sent).toHaveLength(1);
    expect(broadcast.calls).toBe(1);
  });

  it('a second call still answers the entry when the worker has come to be held', async () => {
    const { service, sent, control } = setup();
    const first = await service.prepare(SID, CALLER);
    control.held = true;

    expect(await service.prepare(SID, CALLER)).toEqual(first);
    expect(sent).toHaveLength(1);
  });

  it('concurrent calls share one run', async () => {
    const { service, sent, control } = setup();
    let release!: () => void;
    control.gate = new Promise((resolve) => (release = resolve));

    const both = Promise.all([service.prepare(SID, CALLER), service.prepare(SID, CALLER)]);
    await Bun.sleep(0);
    release();
    const [first, second] = await both;

    expect(first).toEqual(second);
    expect(sent).toHaveLength(1);
  });

  it('a cancel during a prepare is a conflict', async () => {
    const { service, control } = setup();
    let release!: () => void;
    control.gate = new Promise((resolve) => (release = resolve));
    const run = service.prepare(SID, CALLER);
    await Bun.sleep(0);

    await expect(service.cancel(SID, CALLER)).rejects.toBeInstanceOf(SessionConversionConflictError);
    release();
    await run;
  });

  it('is a conflict while something else holds the lock, and sends nothing', async () => {
    const { service, sent, locks } = setup();
    locks.add(SID);

    await expect(service.prepare(SID, CALLER)).rejects.toBeInstanceOf(SessionConversionConflictError);
    await expect(service.cancel(SID, CALLER)).rejects.toBeInstanceOf(SessionConversionConflictError);
    expect(sent).toEqual([]);
    expect(locks.has(SID)).toBe(true);
  });

  it('refuses a paused session and releases the lock', async () => {
    const { service, sent, locks, control } = setup();
    control.live = false;

    const err = await service.prepare(SID, CALLER).catch((e) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain('resume the session first');
    expect(sent).toEqual([]);
    expect(locks.size).toBe(0);
  });

  it('answers null for a session with no agent worker, with no entry and nothing sent', async () => {
    const { service, state, sent, broadcast, control } = setup();
    control.recipient = null;

    expect(await service.prepare(SID, CALLER)).toEqual({ prepareForConversion: null });
    expect(state.has(SID)).toBe(false);
    expect(sent).toEqual([]);
    expect(broadcast.calls).toBe(0);
  });

  for (const [delivery, reason] of [
    ['throw', 'the PTY is not active'],
    ['hang', 'timed out after 20 ms'],
  ] as const) {
    it(`a delivery that ${delivery === 'throw' ? 'fails' : 'does not finish'} leaves no prepare behind, and a later one succeeds`, async () => {
      const { service, state, locks, control, broadcast } = setup();
      control.delivery = delivery;
      const logged = spyOn(rootLogger, 'error');

      let err;
      try {
        err = await service.prepare(SID, CALLER).catch((e) => e);
      } finally {
        logged.mockRestore();
      }

      expect(err).toBeInstanceOf(ConversionPrepareFailedError);
      expect(err).toMatchObject({ statusCode: 409, code: 'conversion_prepare_failed' });
      expect(err.message).toContain(reason);
      expect(state.has(SID)).toBe(false);
      expect(broadcast.calls).toBe(0);
      expect(control.discarded).toBe(1);
      expect(locks.size).toBe(0);

      control.delivery = 'ok';
      expect((await service.prepare(SID, CALLER)).prepareForConversion).not.toBeNull();
    });
  }
});

describe('remind', () => {
  it('sends the reminder to the worker of the entry, once, and leaves what was counted', async () => {
    const { service, state, sent, broadcast, locks } = setup();
    await service.prepare(SID, CALLER);
    state.onActivity(SID, 'worker-1', 'active');

    const result = await service.remind(SID, CALLER);

    expect(sent.slice(1)).toEqual([{ workerId: 'worker-1', content: CONVERSION_REMINDER_MESSAGE, requireRunning: true }]);
    expect(result.prepareForConversion).toEqual(state.read(SID));
    expect(broadcast.calls).toBe(1);
    expect(locks.size).toBe(0);
    // The activity seen before the reminder still counts.
    state.onActivity(SID, 'worker-1', 'idle');
    expect(state.read(SID)?.ready).toBe(true);
  });

  it('a worker that reported nothing is ready after the reminder once it was active and then idle', async () => {
    const { service, state } = setup();
    await service.prepare(SID, CALLER);

    await service.remind(SID, CALLER);
    expect(state.read(SID)?.ready).toBe(false);
    state.onActivity(SID, 'worker-1', 'active');
    state.onActivity(SID, 'worker-1', 'idle');

    expect(state.read(SID)?.ready).toBe(true);
  });

  it('is a 409 with no prepare in progress, and sends nothing', async () => {
    const { service, sent, locks } = setup();

    const err = await service.remind(SID, CALLER).catch((e) => e);

    expect(err).toBeInstanceOf(ConversionPrepareFailedError);
    expect(err.message).toBe('no prepare is in progress');
    expect(sent).toEqual([]);
    expect(locks.size).toBe(0);
  });

  for (const delivery of ['throw', 'hang'] as const) {
    it(`a delivery that ${delivery === 'throw' ? 'fails' : 'does not finish'} is a 409, keeps the entry and releases the lock`, async () => {
      const { service, state, locks, control } = setup();
      await service.prepare(SID, CALLER);
      control.delivery = delivery;

      const err = await service.remind(SID, CALLER).catch((e) => e);

      expect(err).toBeInstanceOf(ConversionPrepareFailedError);
      expect(err.message).toContain(delivery === 'throw' ? 'the PTY is not active' : 'timed out');
      expect(state.has(SID)).toBe(true);
      expect(control.discarded).toBe(1);
      expect(locks.size).toBe(0);
    });
  }

  it('is a conflict while something else holds the lock', async () => {
    const { service, sent, locks } = setup();
    locks.add(SID);

    await expect(service.remind(SID, CALLER)).rejects.toBeInstanceOf(SessionConversionConflictError);
    expect(sent).toEqual([]);
  });
});

describe('a reminder that could not be delivered', () => {
  const same = { isSame: () => true, isHeld: () => false };
  const senders = [
    ['the user asks for', (service: ConversionPrepareService) => service.remind(SID, CALLER).catch(() => {})],
    ['the server sends itself', (service: ConversionPrepareService) => service.remindReturnedWorker(SID, 'worker-1', same)],
  ] as const;

  /** A turn of the embedded worker. */
  function turn(state: ConversionPrepareState) {
    state.onActivity(SID, 'worker-1', 'active');
    state.onActivity(SID, 'worker-1', 'idle');
  }

  for (const [who, send] of senders) {
    it(`which ${who}, leaves a dropped hand-off dropped, so a later turn is not a reply`, async () => {
      const { service, state, control, running } = setup();
      await service.prepare(SID, CALLER);
      // The process goes away: what was handed to it no longer counts.
      running.value = false;
      state.onActivity(SID, 'worker-1', 'idle');
      running.value = true;
      control.delivery = 'throw';

      await send(service);
      turn(state);

      expect(state.read(SID)?.ready).toBe(false);
    });

    it(`which ${who}, keeps the hand-off of the request, so a later turn is still a reply`, async () => {
      const { service, state, control } = setup();
      await service.prepare(SID, CALLER);
      control.delivery = 'throw';

      await send(service);
      turn(state);

      expect(state.read(SID)?.ready).toBe(true);
    });
  }

  it('which follows a delivered one of the user, keeps what that one handed over', async () => {
    const { service, state, control, running } = setup();
    await service.prepare(SID, CALLER);
    running.value = false;
    state.onActivity(SID, 'worker-1', 'idle');
    running.value = true;
    await service.remind(SID, CALLER);
    control.delivery = 'throw';

    await service.remindReturnedWorker(SID, 'worker-1', same);
    turn(state);

    expect(state.read(SID)?.ready).toBe(true);
  });
});

describe('cancel', () => {
  it('removes the entry and tells the agent', async () => {
    const { service, state, sent, broadcast, locks } = setup();
    await service.prepare(SID, CALLER);

    expect(await service.cancel(SID, CALLER)).toEqual({ prepareForConversion: null });

    expect(state.has(SID)).toBe(false);
    expect(sent[1]).toEqual({ workerId: 'worker-1', content: CONVERSION_CANCELLED_MESSAGE, requireRunning: false });
    expect(broadcast.calls).toBe(2);
    expect(locks.size).toBe(0);
  });

  it('sends nothing when there is no entry', async () => {
    const { service, sent, broadcast } = setup();

    expect(await service.cancel(SID, CALLER)).toEqual({ prepareForConversion: null });
    expect(sent).toEqual([]);
    expect(broadcast.calls).toBe(0);
  });

  it('succeeds and logs an error when the agent cannot be told', async () => {
    const { service, state, locks, control } = setup();
    await service.prepare(SID, CALLER);
    control.delivery = 'throw';
    const logged = spyOn(rootLogger, 'error');
    try {

      expect(await service.cancel(SID, CALLER)).toEqual({ prepareForConversion: null });

      expect(logged.mock.calls.map((call) => call[1])).toContain('Could not tell the agent that the conversion was cancelled');
    } finally {
      logged.mockRestore();
    }
    expect(state.has(SID)).toBe(false);
    expect(control.discarded).toBe(1);
    expect(locks.size).toBe(0);
  });

  it('is refused for a caller the conversion does not authorize, and keeps the entry', async () => {
    let allowed = true;
    const { service, state } = setup({
      conversion: {
        checkPreparable: async () => ({ recipientWorkerId: 'worker-1' }),
        authorizeOwner: async () => {
          if (!allowed) throw new ForbiddenError('not yours');
          return { id: SID, type: 'worktree', locationPath: '/wt' };
        },
      },
    });
    await service.prepare(SID, CALLER);
    allowed = false;

    await expect(service.cancel(SID, CALLER)).rejects.toBeInstanceOf(ForbiddenError);
    expect(state.has(SID)).toBe(true);
  });
});

describe('the reminder to a worker that came back', () => {
  const same = { isSame: () => true, isHeld: () => false };

  async function preparing() {
    const harness = setup();
    await harness.service.prepare(SID, CALLER);
    harness.sent.length = 0;
    return harness;
  }

  it('a reminder still in flight across a cancel and a new prepare does not count as the new hand-off', async () => {
    const { service, state, control } = setup();
    await service.prepare(SID, CALLER);
    const reminder = Promise.withResolvers<void>();
    control.gate = reminder.promise;
    const reminding = service.remindReturnedWorker(SID, 'worker-1', same);
    control.gate = undefined;
    await service.cancel(SID, CALLER);
    const request = Promise.withResolvers<void>();
    control.gate = request.promise;
    const preparing = service.prepare(SID, CALLER);
    await Bun.sleep(0);

    reminder.resolve();
    await reminding;
    // A turn that ran before the new request reached the agent.
    state.onActivity(SID, 'worker-1', 'active');
    state.onActivity(SID, 'worker-1', 'idle');
    request.resolve();
    await preparing;

    expect(state.read(SID)?.ready).toBe(false);
  });

  it('sends the reminder without taking the lifecycle lock', async () => {
    const { service, sent, locks } = await preparing();
    locks.add(SID); // a resume or a conversion holds it

    await service.remindReturnedWorker(SID, 'worker-1', same);

    expect(sent).toEqual([{ workerId: 'worker-1', content: CONVERSION_REMINDER_MESSAGE, requireRunning: true }]);
  });

  for (const [name, arrange] of [
    ['there is no entry', (h) => void h.state.remove(SID)],
    ['the entry is ending', (h) => h.state.markEnding(SID)],
    [
      'the worker has replied',
      (h) => {
        h.state.onActivity(SID, 'worker-1', 'active');
        h.state.onActivity(SID, 'worker-1', 'idle');
      },
    ],
  ] as Array<[string, (h: Awaited<ReturnType<typeof preparing>>) => void]>) {
    it(`sends nothing when ${name}`, async () => {
      const harness = await preparing();
      arrange(harness);

      await harness.service.remindReturnedWorker(SID, 'worker-1', same);

      expect(harness.sent).toEqual([]);
    });
  }

  it('sends nothing to another worker, a replaced one, or a held one, and warns for the held one', async () => {
    const { service, sent } = await preparing();
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    try {
      await service.remindReturnedWorker(SID, 'other-worker', same);
      await service.remindReturnedWorker(SID, 'worker-1', { ...same, isSame: () => false });
      expect(warn).not.toHaveBeenCalled();
      await service.remindReturnedWorker(SID, 'worker-1', { ...same, isHeld: () => true });

      expect(sent).toEqual([]);
      expect(warn.mock.calls[0]?.[0]).toMatchObject({ sessionId: SID, workerId: 'worker-1', reason: 'held' });
    } finally {
      warn.mockRestore();
    }
  });

  it('only warns when the send fails, and keeps the entry', async () => {
    const { service, state, control } = await preparing();
    control.delivery = 'throw';
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    try {
      await service.remindReturnedWorker(SID, 'worker-1', same);

      expect(warn.mock.calls.length).toBeGreaterThan(0);
      expect(state.read(SID)).toMatchObject({ workerId: 'worker-1', ready: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('makes an embedded worker ready by a turn after it, not by one before it', async () => {
    const { service, state, running } = await preparing();
    state.onActivity(SID, 'worker-1', 'active');
    running.value = false;
    state.onActivity(SID, 'worker-1', 'idle'); // its process went away
    running.value = true;
    state.onActivity(SID, 'worker-1', 'active'); // a turn before the reminder
    state.onActivity(SID, 'worker-1', 'idle');
    expect(state.read(SID)?.ready).toBe(false);

    await service.remindReturnedWorker(SID, 'worker-1', same);
    state.onActivity(SID, 'worker-1', 'active');
    state.onActivity(SID, 'worker-1', 'idle');

    expect(state.read(SID)?.ready).toBe(true);
  });
});
