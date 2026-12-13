/**
 * Topic-split test for `SessionManager`: what a restart refused because another
 * restart of the same worker is in progress leaves alone, and how a bulk restart
 * reports such a worker.
 *
 * With the production files as they were before the gate, every test here
 * failed:
 * - skips a terminal agent worker that is mid-restart and restarts the others
 * - skips an embedded worker that is mid-restart without classifying it
 * - refuses a restart while a bulk restart of the embedded worker is in flight
 * - sends no automatic prepare reminder
 * - ends no prepare entry
 * - leaves the first restart's hold mark set and runs no flush, for "a terminal restart"
 * - leaves the first restart's hold mark set and runs no flush, for "a switch to embedded"
 */
import { describe, it, expect, mock, spyOn } from 'bun:test';
import {
  h,
  EMBEDDED_DEF,
  registerOtherAgent,
  installConversionHoldHarness,
  internalAgent,
  createSession,
  workerOfType,
  settle,
  sleep,
  until,
  ready,
  beforeClose,
} from './conversion-hold-harness.js';
import { ConversionPrepareState } from '../conversion-prepare-state.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import type { EmbeddedAgentWorkerService } from '../embedded-agent-worker-service.js';
import type { WorkerLifecycleManager, WorkerLifecycleDeps } from '../worker-lifecycle-manager.js';
import type { WorkerManager } from '../worker-manager.js';

const REFUSAL = {
  statusCode: 409,
  code: 'worker_restart_in_progress',
  message: 'This agent is already restarting. Try again in a moment.',
};
const SKIPPED = { outcome: 'skipped', error: 'Restart already in progress' } as const;

const lifecycleDeps = () =>
  (
    (h.manager as unknown as { workerLifecycleManager: WorkerLifecycleManager })
      .workerLifecycleManager as unknown as { deps: WorkerLifecycleDeps }
  ).deps;
const workerManager = () => (h.manager as unknown as { workerManager: WorkerManager }).workerManager;
const embeddedService = () =>
  (h.manager as unknown as { embeddedAgentWorkerService: EmbeddedAgentWorkerService }).embeddedAgentWorkerService;

function gatedOnce() {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeClose.push(async () => gate.resolve());
  return {
    reached: reached.promise,
    release: () => gate.resolve(),
    stop: async () => {
      reached.resolve();
      await gate.promise;
    },
  };
}

/** Restart the terminal agent worker and stop it before the new terminal exists. */
async function restartStopped(sessionId: string, workerId: string) {
  const hold = gatedOnce();
  const manager = workerManager();
  const original = manager.activateAgentWorkerPty.bind(manager);
  let stopped = false;
  spyOn(manager, 'activateAgentWorkerPty').mockImplementation(async (worker, params) => {
    if (!stopped && worker.id === workerId) {
      stopped = true;
      await hold.stop();
    }
    await original(worker, params);
  });
  const restart = h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
  restart.catch(() => {});
  await hold.reached;
  return { restart, release: hold.release };
}

async function sessionWithWorker(options: { embedded?: boolean; createdBy?: string } = {}) {
  const session = await createSession({ createdBy: options.createdBy ?? h.ownerId, embedded: options.embedded });
  const workerId = workerOfType(session, options.embedded ? 'embedded-agent' : 'agent').id;
  return { sessionId: session.id, workerId };
}

describe('SessionManager: a restart of a worker already restarting', () => {
  installConversionHoldHarness();

  describe('in a bulk restart', () => {
    it('skips a terminal agent worker that is mid-restart and restarts the others', async () => {
      const { sessionId, workerId } = await sessionWithWorker();
      const second = (await h.manager.createWorker(sessionId, {
        type: 'agent',
        agentId: CLAUDE_CODE_AGENT_ID,
        name: 'Second',
      }))!;
      const first = await restartStopped(sessionId, workerId);

      const result = await h.manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.results.find((r) => r.workerId === workerId)).toEqual({
        sessionId, workerId, workerType: 'agent', ...SKIPPED,
      });
      expect(result.results.find((r) => r.workerId === second.id)?.outcome).toBe('restarted');
      expect(result).toMatchObject({
        restarted: 1,
        failed: 0,
        skipped: result.results.length - 1,
      });
      first.release();
      expect(await first.restart).not.toBeNull();
    });

    it('skips an embedded worker that is mid-restart without classifying it', async () => {
      const { sessionId, workerId } = await sessionWithWorker({ embedded: true });
      const other = await sessionWithWorker({ embedded: true });
      const hold = gatedOnce();
      spyOn(lifecycleDeps(), 'deactivateEmbeddedAgentWorker').mockResolvedValue(undefined);
      spyOn(lifecycleDeps(), 'activateEmbeddedAgentWorker').mockImplementationOnce(hold.stop);
      const restartIfActive = spyOn(embeddedService(), 'restartIfActive').mockResolvedValue('restarted');
      spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);
      const first = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id);
      await hold.reached;

      const result = await h.manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.results.find((r) => r.workerId === workerId)).toEqual({
        sessionId, workerId, workerType: 'embedded-agent', ...SKIPPED,
      });
      expect(restartIfActive.mock.calls).toEqual([[other.sessionId, other.workerId]]);
      expect(result).toMatchObject({ restarted: 1, failed: 0, skipped: result.results.length - 1 });
      hold.release();
      await first;
    });

    it('refuses a restart while a bulk restart of the embedded worker is in flight', async () => {
      const { sessionId, workerId } = await sessionWithWorker({ embedded: true });
      const hold = gatedOnce();
      spyOn(lifecycleDeps(), 'deactivateEmbeddedAgentWorker').mockResolvedValue(undefined);
      spyOn(lifecycleDeps(), 'activateEmbeddedAgentWorker').mockResolvedValue(undefined);
      spyOn(embeddedService(), 'restartIfActive').mockImplementation(async () => {
        await hold.stop();
        return 'skipped';
      });
      const bulk = h.manager.restartAllAgentWorkers({ kind: 'all' });
      await hold.reached;

      await expect(
        h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id),
      ).rejects.toMatchObject(REFUSAL);

      hold.release();
      await bulk;
    });
  });

  describe('with a prepare entry not yet replied to', () => {
    /** The real prepare state with a published entry, and a reminder that only counts. */
    async function prepared() {
      const { sessionId, workerId } = await sessionWithWorker();
      const state = new ConversionPrepareState({
        countWakeups: () => 0,
        countProcesses: () => 0,
        broadcastSession: (id) => h.manager.broadcastSession(id),
        terminalQuietMs: 40,
        isEmbeddedWorkerServing: () => true,
        findTerminalWorker: (id, wid) => {
          const worker = h.manager.getWorker(id, wid);
          return worker?.type === 'agent' ? worker : null;
        },
      });
      h.manager.setConversionPrepare(state);
      const remind = mock(async () => {});
      h.manager.setPrepareReminder({ remindReturnedWorker: remind });
      state.begin(sessionId, workerId);
      state.handOffListener(sessionId)();
      state.publish(sessionId);
      await settle();
      return { sessionId, workerId, state, remind };
    }

    it('sends no automatic prepare reminder', async () => {
      const { sessionId, workerId, remind } = await prepared();
      const first = await restartStopped(sessionId, workerId);

      await expect(h.manager.restartAgentWorker(sessionId, workerId, 'fresh')).rejects.toMatchObject(REFUSAL);
      await sleep(600);
      expect(remind).not.toHaveBeenCalled();

      first.release();
      await first.restart;
      ready(internalAgent(sessionId, workerId).pty as never);
      await until(() => remind.mock.calls.length === 1);
    });

    it('ends no prepare entry', async () => {
      const { sessionId, workerId, state } = await prepared();
      const otherAgent = await registerOtherAgent();
      const first = await restartStopped(sessionId, workerId);

      await expect(
        h.manager.restartAgentWorker(sessionId, workerId, 'fresh', otherAgent),
      ).rejects.toMatchObject(REFUSAL);

      expect(state.read(sessionId)).toMatchObject({ workerId });
      first.release();
      await first.restart;
      expect(state.read(sessionId)).toMatchObject({ workerId });
    });
  });

  describe('of a held kind of worker', () => {
    interface Holds {
      restarting: Map<string, unknown>;
      markRestarting: (...args: never[]) => unknown;
      flushRestartedWorker: (...args: never[]) => Promise<void>;
      abortRestart: (...args: never[]) => void;
      forget: (...args: never[]) => Promise<void>;
    }
    const holds = () => (h.manager as unknown as { conversionHolds: Holds }).conversionHolds;

    const seconds = {
      'a terminal restart': (sessionId: string, workerId: string) =>
        h.manager.restartAgentWorker(sessionId, workerId, 'fresh'),
      'a switch to embedded': (sessionId: string, workerId: string) =>
        h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id),
    };

    for (const [name, second] of Object.entries(seconds)) {
      it(`leaves the first restart's hold mark set and runs no flush, for "${name}"`, async () => {
        const { sessionId, workerId } = await sessionWithWorker({ createdBy: h.sharedId });
        spyOn(lifecycleDeps(), 'activateEmbeddedAgentWorker').mockResolvedValue(undefined);
        const first = await restartStopped(sessionId, workerId);
        const marks = [...holds().restarting.values()];
        expect(marks).toHaveLength(1);
        const spies = [
          spyOn(holds(), 'markRestarting'),
          spyOn(holds(), 'flushRestartedWorker'),
          spyOn(holds(), 'abortRestart'),
          spyOn(holds(), 'forget'),
        ];

        await expect(second(sessionId, workerId)).rejects.toMatchObject(REFUSAL);

        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
        expect([...holds().restarting.values()][0]).toBe(marks[0]);
        first.release();
        await first.restart;
      });
    }
  });
});
