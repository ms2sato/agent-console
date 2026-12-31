/**
 * The poll of the current conversation, run by a `SessionManager`: which agent
 * workers it asks, and when. Time is set by the test and ticks are run by it.
 */
import {
  installCurrentConversationHarness,
  h,
  setup,
  setupPolled,
  typeInto,
  addWorker,
  agentWorker,
  savedId,
  known,
  LIVE_ID,
} from './current-conversation-harness.js';
import { describe, it, expect, beforeEach, afterEach, setSystemTime, spyOn } from 'bun:test';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { CurrentConversation } from '../agents/current-conversation.js';

const T0 = Date.parse('2030-01-01T00:00:00Z');
const at = (seconds: number) => setSystemTime(new Date(T0 + seconds * 1000));
const unknown = (reason: Extract<CurrentConversation, { kind: 'unknown' }>['reason']): CurrentConversation => ({
  kind: 'unknown',
  reason,
});

/** Lets every continuation that needs no timer run. */
async function turns() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('CurrentConversationPoll: what it asks', () => {
  installCurrentConversationHarness();
  beforeEach(() => void at(0));
  afterEach(() => void setSystemTime());

  describe('the timer', () => {
    it('is started once, every 60 seconds by default, and stopped by dispose', async () => {
      const { manager, timers } = await setupPolled();

      expect(timers.map((t) => [t.intervalMs, t.stopped])).toEqual([[60_000, false]]);
      manager.dispose();
      expect(timers[0]!.stopped).toBe(true);
    });

    it('takes its interval from the constructor option', async () => {
      const { timers } = await setupPolled({ currentConversationPollIntervalMs: 1234 });

      expect(timers.map((t) => t.intervalMs)).toEqual([1234]);
    });

    it('leaves no real timer behind after dispose', async () => {
      const set = spyOn(globalThis, 'setInterval');
      const clear = spyOn(globalThis, 'clearInterval');
      try {
        const { manager } = await setup(undefined, undefined, undefined, { currentConversationPollIntervalMs: 987_654 });
        const started: unknown[] = set.mock.calls.flatMap((call, i) => (call[1] === 987_654 ? [set.mock.results[i]!.value] : []));

        expect(started).toHaveLength(1);
        manager.dispose();
        expect(clear.mock.calls.some((call) => call[0] === started[0])).toBe(true);
      } finally {
        set.mockRestore();
        clear.mockRestore();
      }
    });

    it('does not keep a process alive by itself', async () => {
      const set = spyOn(globalThis, 'setInterval');
      try {
        await setup(undefined, undefined, undefined, { currentConversationPollIntervalMs: 987_654 });
        const index = set.mock.calls.findIndex((call) => call[1] === 987_654);
        const handle = set.mock.results[index]!.value as unknown as ReturnType<typeof setInterval>;

        expect((handle as Extract<typeof handle, { hasRef(): boolean }>).hasRef()).toBe(false);
      } finally {
        set.mockRestore();
      }
    });

    it('asks nothing when it fires after dispose', async () => {
      const { manager, sessionId, workerId, tick } = await setupPolled();
      typeInto(manager, sessionId, workerId);
      manager.dispose();
      at(60);

      await tick();

      expect(h.asked).toHaveLength(0);
    });
  });

  describe('a tick', () => {
    it('adopts and saves the conversation a worker moved to after input', async () => {
      const { manager, sessionId, workerId, worker, tick } = await setupPolled();
      typeInto(manager, sessionId, workerId);
      at(60);

      await tick();

      expect(h.asked).toHaveLength(1);
      expect(worker.sdkSessionId).toBe(LIVE_ID);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    });

    it('asks nothing in ten ticks of a worker that only printed or got server text', async () => {
      const { manager, sessionId, workerId, worker, tick } = await setupPolled();
      for (let i = 1; i <= 10; i++) {
        at(i * 60 - 1);
        (worker.pty as MockPty).simulateData(`output ${i}\r\n`);
        manager.writeWorkerInput(sessionId, workerId, 'notice\r', 'server');
        at(i * 60);
        await tick();
      }
      expect(h.asked).toHaveLength(0);

      typeInto(manager, sessionId, workerId);
      await tick();
      expect(h.asked).toHaveLength(1);
    });

    it('does nothing with no worker at all', async () => {
      const { manager, sessionId, workerId, tick } = await setupPolled();
      typeInto(manager, sessionId, workerId);
      await manager.deleteWorker(sessionId, workerId);
      at(60);

      await tick();

      expect(h.asked).toHaveLength(0);
    });

    it('asks only agent workers that still have a terminal', async () => {
      const { manager, sessionId, workerId, worker, tick } = await setupPolled();
      const exitedId = await addWorker(manager, sessionId, 'agent');
      const terminalId = await addWorker(manager, sessionId, 'terminal');
      for (const id of [workerId, exitedId, terminalId]) typeInto(manager, sessionId, id);
      await (agentWorker(manager, sessionId, exitedId).pty as MockPty).simulateExit(0);
      at(60);

      await tick();

      expect(h.asked.map((q) => q.ptyPid)).toEqual([worker.pty!.pid]);
    });

    it('asks the workers one at a time', async () => {
      const { manager, sessionId, workerId, tick } = await setupPolled();
      const secondId = await addWorker(manager, sessionId, 'agent');
      typeInto(manager, sessionId, workerId);
      typeInto(manager, sessionId, secondId);
      let inFlight = 0;
      let most = 0;
      h.answer = async () => {
        most = Math.max(most, ++inFlight);
        await turns();
        inFlight--;
        return known(LIVE_ID);
      };
      at(60);

      await tick();

      expect(h.asked).toHaveLength(2);
      expect(most).toBe(1);
    });

    it('is not started again while it is still running', async () => {
      const { manager, sessionId, workerId, tick } = await setupPolled();
      typeInto(manager, sessionId, workerId);
      const called = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<CurrentConversation>();
      h.answer = () => {
        called.resolve();
        return answer.promise;
      };
      at(60);
      const first = tick();
      await called.promise;

      const second = tick();
      await turns();
      answer.resolve(known(LIVE_ID));
      await Promise.all([first, second]);

      expect(h.asked).toHaveLength(1);
    });
  });

  describe('which workers stay due', () => {
    async function typed() {
      const polled = await setupPolled();
      const type = () => typeInto(polled.manager, polled.sessionId, polled.workerId);
      const tickAt = async (seconds: number) => {
        at(seconds);
        await polled.tick();
        return h.asked.length;
      };
      return { ...polled, type, tickAt };
    }

    it('reads a worker once for one input, and again after the next', async () => {
      const { type, tickAt } = await typed();
      type();

      expect(await tickAt(60)).toBe(1);
      expect(await tickAt(120)).toBe(1);
      type();
      expect(await tickAt(180)).toBe(2);
    });

    it.each([
      { before: 5, reads: 2 },
      { before: 4, reads: 2 },
      { before: 6, reads: 1 },
    ])('input $before s before a read is read $reads time(s)', async ({ before, reads }) => {
      const { type, tickAt } = await typed();
      at(100);
      type();

      expect(await tickAt(100 + before)).toBe(1);
      expect(await tickAt(160 + before)).toBe(reads);
      expect(await tickAt(220 + before)).toBe(reads);
    });

    it('reads again a worker typed into while it was being read', async () => {
      const { type, tickAt } = await typed();
      type();
      h.answer = async () => {
        if (h.asked.length === 1) {
          at(70);
          type();
          // The read ends long after the input: its start is what counts.
          at(90);
        }
        return known(LIVE_ID);
      };

      expect(await tickAt(60)).toBe(1);
      expect(await tickAt(120)).toBe(2);
    });

    it.each(['refused', 'unreadable'] as const)('keeps a worker due after %s', async (reason) => {
      const { type, tickAt, worker, storedId } = await typed();
      type();
      h.answer = async () => unknown(reason);

      expect(await tickAt(60)).toBe(1);
      expect(await tickAt(120)).toBe(2);
      expect(worker.sdkSessionId).toBe(storedId);
      h.answer = async () => known(LIVE_ID);
      expect(await tickAt(180)).toBe(3);
      expect(await tickAt(240)).toBe(3);
    });

    it.each(['refused', 'unreadable'] as const)('gives up after three %s answers until the next input', async (reason) => {
      const { type, tickAt } = await typed();
      h.answer = async () => unknown(reason);
      type();
      expect(await tickAt(60)).toBe(1);
      expect(await tickAt(120)).toBe(2);

      // An input restarts the count.
      at(150);
      type();
      expect(await tickAt(180)).toBe(3);
      expect(await tickAt(240)).toBe(4);
      expect(await tickAt(300)).toBe(5);
      expect(await tickAt(360)).toBe(5);

      at(390);
      type();
      expect(await tickAt(420)).toBe(6);
    });

    it.each(['no-record', 'elsewhere', 'unsupported'] as const)('clears a worker after %s until the next input', async (reason) => {
      const { type, tickAt } = await typed();
      type();
      h.answer = async () => unknown(reason);

      expect(await tickAt(60)).toBe(1);
      expect(await tickAt(120)).toBe(1);
      type();
      expect(await tickAt(180)).toBe(2);
    });

    it('asks each of several unsupported workers once, then none', async () => {
      const { manager, sessionId, type, tickAt } = await typed();
      const secondId = await addWorker(manager, sessionId, 'agent');
      type();
      typeInto(manager, sessionId, secondId);
      h.answer = async () => unknown('unsupported');

      expect(await tickAt(60)).toBe(2);
      expect(await tickAt(120)).toBe(2);
    });
  });
});
