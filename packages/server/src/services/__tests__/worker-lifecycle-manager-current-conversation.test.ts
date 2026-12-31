/**
 * A restart that continues asks which conversation the old terminal is in, and the
 * new worker continues that one.
 */
import {
  installCurrentConversationHarness,
  h,
  setup,
  settled,
  agentWorker,
  savedId,
  typedInto,
  until,
  known,
  LIVE_ID,
  ptyFactory,
} from './current-conversation-harness.js';
import { describe, it, expect, spyOn } from 'bun:test';
import { MockPty } from '../../__tests__/utils/mock-pty.js';

describe('WorkerLifecycleManager: the current conversation at a restart', () => {
  installCurrentConversationHarness();

  describe('restart', () => {
    it('asks before the old terminal is stopped, and the new worker continues the adopted id', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      let killedWhenAsked: boolean | undefined;
      const oldPty = worker.pty as MockPty;
      h.answer = async () => {
        killedWhenAsked = oldPty.killed;
        return known(LIVE_ID);
      };

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(h.asked).toHaveLength(1);
      expect(killedWhenAsked).toBe(false);
      expect(agentWorker(manager, sessionId, workerId).sdkSessionId).toBe(LIVE_ID);
      expect(typedInto(ptyFactory.instances.at(-1)!)).toContain(`--resume '${LIVE_ID}'`);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    });

    it('saves nothing extra when the answer is the stored id', async () => {
      const { manager, sessionId, workerId, storedId } = await setup();
      const save = spyOn(h.sessionRepository, 'save');
      h.answer = async () => ({ kind: 'unknown', reason: 'no-record' });
      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);
      const savesOfARestart = save.mock.calls.length;
      save.mockClear();
      h.answer = async () => known(storedId);

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(h.asked).toHaveLength(2);
      expect(save.mock.calls).toHaveLength(savesOfARestart);
    });

    it.each(['isPausing', 'isDeleting'] as const)(
      'writes nothing when the session turned %s between question and answer',
      async (guard) => {
        const { manager, sessionId, workerId, worker, storedId } = await setup();
        let restore = () => {};
        h.answer = async () => {
          const spy = spyOn(manager, guard).mockReturnValue(true);
          restore = () => spy.mockRestore();
          return known(LIVE_ID);
        };
        // The stop comes after the answer was applied; what follows it must see the session as usual.
        const workerManager = manager['workerManager'];
        const kill = workerManager.killWorker.bind(workerManager);
        spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
          restore();
          await kill(target, id);
        });
        try {
          await manager.restartAgentWorker(sessionId, workerId, 'continue');
          await settled(manager, sessionId);
        } finally {
          restore();
        }

        expect(h.asked).toHaveLength(1);
        expect(worker.sdkSessionId).toBe(storedId);
        expect(await savedId(sessionId, workerId)).toBe(storedId);
      },
    );

    it('asks nothing for a new conversation or another agent', async () => {
      const { manager, sessionId, workerId } = await setup();
      const other = await h.agentManager.registerAgent({
        name: 'Other Agent',
        commandTemplate: 'other-agent {{prompt}}',
        continueTemplate: 'other-agent -c',
      });
      // Positive control: a continuing restart asks.
      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);
      expect(h.asked).toHaveLength(1);

      await manager.restartAgentWorker(sessionId, workerId, 'fresh');
      await settled(manager, sessionId);
      await manager.restartAgentWorker(sessionId, workerId, 'continue', other.id);
      await settled(manager, sessionId);

      expect(h.asked).toHaveLength(1);
    });
  });

  describe('an answer later than the bound', () => {
    it('writes nothing for an answer that comes after it', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup(undefined, undefined, 20);
      const lookup = Promise.withResolvers<Record<string, string>>();
      spyOn(manager, 'getWorkerRepositoryEnvVars').mockImplementationOnce(() => lookup.promise);
      let idWhenStopped: string | null = null;
      const workerManager = manager['workerManager'];
      const kill = workerManager.killWorker.bind(workerManager);
      spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
        // Let the late answer arrive while the worker and its terminal are still the asked ones.
        lookup.resolve({});
        await until(() => h.asked.length === 1);
        await Bun.sleep(0);
        idWhenStopped = worker.sdkSessionId;
        await kill(target, id);
      });

      await manager.restartAgentWorker(sessionId, workerId, 'continue');
      await settled(manager, sessionId);

      expect(idWhenStopped as string | null).toBe(storedId);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });
  });
});
