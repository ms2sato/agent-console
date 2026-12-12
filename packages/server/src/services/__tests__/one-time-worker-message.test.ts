import { describe, it, expect } from 'bun:test';
import { OneTimeWorkerMessageDelivery, type OneTimeWorkerMessageDeps } from '../one-time-worker-message.js';

const SID = 's1';
const WID = 'w1';

function setup(type: 'agent' | 'embedded-agent') {
  const state = {
    hasPty: true,
    live: {} as object | undefined,
    pausing: false,
    injectResult: true,
    activationError: null as Error | null,
    sendError: null as Error | null,
    injected: [] as string[],
    sent: [] as string[],
    activations: 0,
  };
  let ready!: () => void;
  let readiness = new Promise<void>((resolve) => { ready = resolve; });
  const deps: OneTimeWorkerMessageDeps = {
    getWorker: () => (state.live ? { type, hasPty: state.hasPty } : undefined),
    getLiveSession: () => state.live,
    isPausing: () => state.pausing,
    waitForWorkerReady: () => readiness,
    injectPtyMessage: (_s, _w, content) => {
      if (state.injectResult) state.injected.push(content);
      return state.injectResult;
    },
    activateEmbeddedWorker: async () => {
      state.activations += 1;
      if (state.activationError) throw state.activationError;
    },
    sendEmbeddedMessage: async (_s, _w, content) => {
      if (state.sendError) throw state.sendError;
      state.sent.push(content);
    },
  };
  return {
    state,
    delivery: new OneTimeWorkerMessageDelivery(deps),
    async becomeReady() {
      ready();
      await Bun.sleep(0);
      readiness = new Promise<void>((resolve) => { ready = resolve; });
    },
  };
}

describe('OneTimeWorkerMessageDelivery', () => {
  describe('a terminal agent', () => {
    it('writes nothing until the worker is ready, then writes once', async () => {
      const { delivery, state, becomeReady } = setup('agent');

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(true);
      expect(state.injected).toEqual([]);

      await becomeReady();
      expect(state.injected).toEqual(['hello']);

      await delivery.onWorkerActivated(SID, WID);
      await becomeReady();
      expect(state.injected).toEqual(['hello']);
    });

    it('holds the message for a worker with no PTY and sends it on its next activation', async () => {
      const { delivery, state, becomeReady } = setup('agent');
      state.hasPty = false;

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(false);

      state.hasPty = true;
      await delivery.onWorkerActivated(SID, WID);
      await becomeReady();
      expect(state.injected).toEqual(['hello']);
    });

    it('holds the message when the session is not running', async () => {
      const { delivery, state, becomeReady } = setup('agent');
      state.live = undefined;

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(false);

      state.live = {};
      await delivery.onWorkerActivated(SID, WID);
      await becomeReady();
      expect(state.injected).toEqual(['hello']);
    });

    const interruptions = [
      ['the session is pausing', (s: ReturnType<typeof setup>['state']) => { s.pausing = true; }],
      ['the session was paused and resumed', (s: ReturnType<typeof setup>['state']) => { s.live = {}; }],
      ['the PTY does not take it', (s: ReturnType<typeof setup>['state']) => { s.injectResult = false; }],
    ] as const;

    for (const [name, interrupt] of interruptions) {
      it(`keeps the message, unsent, when ${name} while waiting`, async () => {
        const { delivery, state, becomeReady } = setup('agent');
        await delivery.deliver(SID, WID, 'hello');

        interrupt(state);
        await becomeReady();
        expect(state.injected).toEqual([]);

        state.pausing = false;
        state.injectResult = true;
        await delivery.onWorkerActivated(SID, WID);
        await becomeReady();
        expect(state.injected).toEqual(['hello']);
      });
    }
  });

  describe('an embedded agent', () => {
    it('activates the worker and sends once', async () => {
      const { delivery, state } = setup('embedded-agent');

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(true);
      await delivery.onWorkerActivated(SID, WID);

      expect(state.sent).toEqual(['hello']);
      expect(state.activations).toBe(1);
    });

    it('holds the message when the worker does not start', async () => {
      const { delivery, state } = setup('embedded-agent');
      state.activationError = new Error('no start');

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(false);
      expect(state.sent).toEqual([]);

      state.activationError = null;
      await delivery.onWorkerActivated(SID, WID);
      expect(state.sent).toEqual(['hello']);
    });

    it('holds the message when the worker does not take it', async () => {
      const { delivery, state } = setup('embedded-agent');
      state.sendError = new Error('turn in progress');

      expect(await delivery.deliver(SID, WID, 'hello')).toBe(true);
      await Bun.sleep(0);

      state.sendError = null;
      await delivery.onWorkerActivated(SID, WID);
      await Bun.sleep(0);
      expect(state.sent).toEqual(['hello']);
    });
  });
});
