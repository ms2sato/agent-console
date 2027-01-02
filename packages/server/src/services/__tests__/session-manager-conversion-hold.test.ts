/**
 * How SessionManager wires the hold of a converted session's completion message:
 * which flushes are gated, what is stored or refused while a worker is held, and
 * what ends a hold.
 */
import { describe, it, expect, spyOn } from 'bun:test';
import {
  h,
  EMBEDDED_DEF,
  registerOtherAgent,
  installConversionHoldHarness,
  readLive,
  LIVE,
  NONE,
  QUIET_MS,
  conversionParams,
  timerParams,
  settle,
  until,
  rowsOf,
  openTodos,
  allTodos,
  internalAgent,
  ptyOf,
  listeners,
  ready,
  typed,
  createSession,
  workerOfType,
  resumed,
  held,
  answer,
} from './conversion-hold-harness.js';
import type { Worker } from '@agent-console/shared';
import type { WorkerLifecycleManager } from '../worker-lifecycle-manager.js';
import type { SessionDeletionService } from '../session-deletion-service.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { CONVERSION_HOLD_REFUSAL } from '../conversion-trust-hold.js';

describe('SessionManager: the conversion hold', () => {
  installConversionHoldHarness();

  describe('where the gate does not apply', () => {
    async function expectUngated(options: { createdBy?: string }) {
      const { session, pty, from } = await resumed(options);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => typed(pty, from).length === 1);
      expect(readLive).not.toHaveBeenCalled();
      expect(await allTodos(session.id)).toHaveLength(0);
      // The ordinary flush deletes the listed rows before it delivers; the digest is itself recorded by the
      // notification outbox, so its own row is deleted once it was written.
      expect(h.events).toEqual(['delete', 'write', 'delete']);
    }

    it('a session owned by a person is flushed as before, even with a conversion message', async () => {
      await expectUngated({ createdBy: h.ownerId });
    });

    it('a shared session without a conversion message is flushed as before', async () => {
      const session = await createSession();
      const workerId = workerOfType(session, 'agent').id;
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, workerId, {
        kind: 'internal-message',
        tag: 'internal:message',
        fields: { source: 'session', from: 'another', summary: 's', path: '/m.md' },
        intent: 'triage',
      });
      await h.manager.resumeSession(session.id);
      ready(ptyOf(session.id, workerId));

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(readLive).not.toHaveBeenCalled();
    });

    it('a conversion message for an embedded agent gates the Claude Code terminal of the session', async () => {
      const session = await createSession({ embedded: true });
      const embedded = workerOfType(session, 'embedded-agent');
      const terminalAgent = (await h.manager.createWorker(session.id, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Claude' }))!;
      spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, embedded.id, conversionParams());
      await h.manager.resumeSession(session.id);
      ready(ptyOf(session.id, terminalAgent.id));

      await until(() => readLive.mock.calls.length > 0);
      await expect(h.manager.sendMessage(session.id, null, terminalAgent.id, 'echo')).rejects.toThrow(CONVERSION_HOLD_REFUSAL);
    });
  });

  describe('while a worker is held', () => {
    it('leaves other workers, user keystrokes, and the same worker after release as before', async () => {
      const { session, workerId, pty, from } = await held();
      const other = (await h.manager.createWorker(session.id, { type: 'agent', agentId: 'claude-code', name: 'Other' }))!;
      const otherWorker = h.manager.getWorker(session.id, other.id)!;
      const otherPty = (otherWorker as unknown as { pty: MockPty }).pty;
      ready(otherPty);
      await h.manager.waitForWorkerReady(session.id, other.id);

      expect(await h.manager.deliverWorkerNotification(session.id, other.id, timerParams('OTHER'))).toEqual({ ok: true });
      expect(otherPty.writtenData.join('')).toContain('OTHER');
      expect(h.manager.writeWorkerInput(session.id, workerId, 'y')).toBe(true);
      expect(typed(pty, from)).toEqual(['y']);

      answer(pty);
      await until(() => listeners(session.id, workerId) === 0);
      expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('AFTER'))).toEqual({ ok: true });
      expect(typed(pty, from).at(-1)).toContain('AFTER');
    });

    it('refuses a composer message, typing and storing nothing; the same send after release is typed', async () => {
      const { session, workerId, pty, from } = await held();

      await expect(h.manager.sendMessage(session.id, null, workerId, 'hello there')).rejects.toThrow(CONVERSION_HOLD_REFUSAL);
      expect(typed(pty, from)).toEqual([]);
      expect(await rowsOf(session.id)).toHaveLength(1);

      answer(pty);
      await until(() => listeners(session.id, workerId) === 0);
      expect(await h.manager.sendMessage(session.id, null, workerId, 'hello there')).not.toBeNull();
      await until(() => pty.writtenData.join('').includes('hello there'));
    });


    it('delivers a notification that arrived during the wait exactly once, after the live judgement', async () => {
      h.record = LIVE;
      const { session, workerId, pty, from } = await resumed({ emit: false });
      await until(() => listeners(session.id, workerId) === 2);

      expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('EARLY-TIMER'))).toEqual({
        ok: true,
        deferred: 'held',
      });
      expect(typed(pty, from)).toEqual([]);
      expect(readLive).not.toHaveBeenCalled();
      ready(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();
      expect(typed(pty, from).join('').split('action=EARLY-TIMER')).toHaveLength(2);
    });

    // Mutation: answering 'held' regardless of a pause in flight fails this case.
    it('a notification for a held worker whose session is being paused is deferred as paused', async () => {
      const { session, workerId, pty } = await held();
      // The pause stays in flight until this terminal reports its exit.
      pty.kill = () => {};
      const pause = h.manager.pauseSession(session.id, 'user');
      expect(h.manager.isPausing(session.id)).toBe(true);

      const result = await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('WHILE-PAUSING'));

      pty.simulateExit(0);
      await pause;
      expect(result).toEqual({ ok: true, deferred: 'paused' });
    });

    it('keeps the conversion message when the row cap evicts, and the digest starts with it', async () => {
      const { session, workerId, pty, from } = await held();
      for (let i = 0; i < 100; i++) {
        await h.manager.deliverWorkerNotification(session.id, workerId, timerParams(`T${i}`));
      }
      const rows = await rowsOf(session.id);
      expect(rows).toHaveLength(100);
      expect(rows[0].paramsJson).toContain('CONVERSION-NOTICE');

      answer(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      const [digest] = typed(pty, from);
      expect(digest.indexOf('CONVERSION-NOTICE')).toBeGreaterThan(0);
      expect(digest.indexOf('CONVERSION-NOTICE')).toBeLessThan(digest.indexOf('action=T99'));
    });
  });

  describe('what ends a hold', () => {
    it('a pause ends the hold: rows kept, no listener, no further read', async () => {
      const { session, workerId } = await held();
      const worker = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await h.manager.pauseSession(session.id, 'user');
      await settle();

      expect(worker.postInjectionOutputWaiters.size).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });

    it('a restart ends the hold and gates the new CLI, keeping one todo', async () => {
      const { session, workerId } = await held();
      const old = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
      const pty = ptyOf(session.id, workerId);
      const from = pty.writtenData.length;
      expect(old.postInjectionOutputWaiters.size).toBe(0);
      ready(pty);
      await until(() => readLive.mock.calls.length > before);
      await settle();
      expect(await openTodos(session.id)).toHaveLength(1);
      expect(typed(pty, from)).toEqual([]);

      answer(pty);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from).join('')).toContain('CONVERSION-NOTICE');
      await until(async () => (await openTodos(session.id)).length === 0);
    });

    it('a restart after the PTY exited still flushes the stored conversion message, gated', async () => {
      const { session, workerId, pty: exited } = await held();
      await exited.simulateExit(0);
      await until(() => internalAgent(session.id, workerId).pty === null);
      h.record = LIVE;

      await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
      const pty = ptyOf(session.id, workerId);
      const from = pty.writtenData.length;
      ready(pty);

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(pty, from).join('')).toContain('CONVERSION-NOTICE');
      await until(async () => (await openTodos(session.id)).length === 0);
    });

    it('deleting the session ends the hold and withdraws the rows and the todo', async () => {
      const { session, workerId } = await held();
      const worker = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      await h.manager.deleteSession(session.id);
      await settle();

      expect(worker.postInjectionOutputWaiters.size).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(await openTodos(session.id)).toHaveLength(0);
    });

    it('server shutdown ends the hold: rows kept, no listener, no timer, no further read', async () => {
      const { session, workerId, pty } = await held();
      const setSpy = spyOn(globalThis, 'setTimeout');
      const clearSpy = spyOn(globalThis, 'clearTimeout');
      const before = readLive.mock.calls.length;
      try {
        pty.simulateData('a');
        const quiet = setSpy.mock.calls.findIndex((call) => call[1] === QUIET_MS);
        expect(quiet).toBeGreaterThanOrEqual(0);

        h.manager.disposeConversionHolds();

        expect(clearSpy.mock.calls.map((call) => call[0])).toContain(setSpy.mock.results[quiet].value as NodeJS.Timeout);
      } finally {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      }
      await settle();

      expect(listeners(session.id, workerId)).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      expect(await rowsOf(session.id)).toHaveLength(1);
    });
  });

  describe('a flush interrupted by a pause', () => {
    it('keeps the rows of the other workers when the pause arrives during the look', async () => {
      const session = await createSession();
      const agentId = workerOfType(session, 'agent').id;
      // An agent the hold never gates: its rows are the ordinary batch.
      const otherAgent = await registerOtherAgent();
      const other = (await h.manager.createWorker(session.id, { type: 'agent', agentId: otherAgent, name: 'Other' }))!;
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, agentId, conversionParams());
      await h.manager.deliverWorkerNotification(session.id, other.id, {
        kind: 'internal-message',
        tag: 'internal:message',
        fields: { source: 'session', from: 'another', summary: 'OTHER', path: '/m.md' },
        intent: 'triage',
      });
      const look = Promise.withResolvers<typeof LIVE>();
      readLive.mockImplementation(() => look.promise);
      await h.manager.resumeSession(session.id);
      expect((await rowsOf(session.id)).map((row) => row.workerId)).toContain(other.id);
      ready(ptyOf(session.id, other.id));
      ready(ptyOf(session.id, agentId));
      await until(() => readLive.mock.calls.length === 1);

      await h.manager.pauseSession(session.id, 'user');
      look.resolve(LIVE);
      await settle();

      const kept = (await rowsOf(session.id)).filter((row) => row.workerId === other.id);
      expect(kept.map((row) => row.kind)).toEqual(['internal-message']);
      expect(h.events).toEqual([]);
    });
  });

  describe('a hold that ended without delivery', () => {
    it('gates the restart of a worker that has no conversion message of its own', async () => {
      const session = await createSession({ embedded: true });
      const embedded = workerOfType(session, 'embedded-agent');
      const agent = (await h.manager.createWorker(session.id, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Claude' }))!;
      spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, embedded.id, conversionParams());
      await h.manager.resumeSession(session.id);
      const exited = ptyOf(session.id, agent.id);
      ready(exited);
      await until(() => readLive.mock.calls.length > 0);
      await exited.simulateExit(0);
      await until(() => internalAgent(session.id, agent.id).pty === null);
      const before = readLive.mock.calls.length;

      await h.manager.restartAgentWorker(session.id, agent.id, 'fresh');
      ready(ptyOf(session.id, agent.id));

      await until(() => readLive.mock.calls.length > before);
      await expect(h.manager.sendMessage(session.id, null, agent.id, 'echo')).rejects.toThrow(CONVERSION_HOLD_REFUSAL);
    });
  });

  describe('the flush after a hold that ended without delivery', () => {
    const message = (summary: string): PtyNotificationParams => ({
      kind: 'internal-message',
      tag: 'internal:message',
      fields: { source: 'session', from: 'another', summary, path: '/m.md' },
      intent: 'triage',
    });

    it('holds again when a pause left only other messages stored', async () => {
      const { session, workerId, pty } = await held();
      // Stored while the conversion message is being released, and the pause follows before its turn.
      let paused: Promise<unknown> | undefined;
      const write = pty.write.bind(pty);
      pty.write = (data: string) => {
        write(data);
        if (paused || !data.includes('CONVERSION-NOTICE')) return;
        paused = h.manager
          .deliverWorkerNotification(session.id, workerId, message('DURING-RELEASE'))
          .then(() => h.manager.pauseSession(session.id, 'user'));
      };
      answer(pty);
      await until(() => paused !== undefined);
      await paused;
      const kept = await rowsOf(session.id);
      expect(kept).toHaveLength(1);
      expect(kept[0].paramsJson).toContain('DURING-RELEASE');
      h.record = NONE;
      const before = readLive.mock.calls.length;

      await h.manager.resumeSession(session.id);
      const resumedPty = ptyOf(session.id, workerId);
      const from = resumedPty.writtenData.length;
      ready(resumedPty);

      await until(() => readLive.mock.calls.length > before);
      await settle();
      expect(typed(resumedPty, from)).toEqual([]);
      expect(await rowsOf(session.id)).toHaveLength(1);

      answer(resumedPty);
      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(typed(resumedPty, from).join('')).toContain('DURING-RELEASE');
    });

    it('is no longer gated once a later hold has delivered', async () => {
      const { session, workerId, pty } = await held();
      await h.manager.pauseSession(session.id, 'user');
      h.record = LIVE;
      await h.manager.resumeSession(session.id);
      ready(ptyOf(session.id, workerId));
      await until(async () => (await rowsOf(session.id)).length === 0 && (await openTodos(session.id)).length === 0);
      expect(pty).not.toBe(ptyOf(session.id, workerId));

      await h.manager.pauseSession(session.id, 'user');
      await h.manager.deliverWorkerNotification(session.id, workerId, message('LATER'));
      const before = readLive.mock.calls.length;
      await h.manager.resumeSession(session.id);
      ready(ptyOf(session.id, workerId));

      await until(async () => (await rowsOf(session.id)).length === 0);
      expect(readLive.mock.calls.length).toBe(before);
    });
  });

  describe('what a deleted session leaves behind', () => {
    const endedKeys = () =>
      (h.manager as unknown as { conversionHolds: { undelivered: Set<string> } }).conversionHolds.undelivered;
    const keysOf = (sessionId: string) => [...endedKeys()].filter((key) => key.startsWith(`${sessionId}:`));

    it('deleting a session forgets its ended-without-delivery keys, and only its own', async () => {
      const { session } = await held();
      const { session: kept } = await held();
      await h.manager.pauseSession(session.id, 'user');
      await h.manager.pauseSession(kept.id, 'user');
      expect(keysOf(session.id)).toHaveLength(1);
      expect(keysOf(kept.id)).toHaveLength(1);

      expect(await h.manager.forceDeleteSession(session.id)).toBe(true);

      expect(keysOf(session.id)).toEqual([]);
      expect(keysOf(kept.id)).toHaveLength(1);
    });

    it('a deletion that did not succeed keeps the ended-without-delivery keys', async () => {
      const { session } = await held();
      await h.manager.pauseSession(session.id, 'user');
      const deletion = (h.manager as unknown as { sessionDeletionService: SessionDeletionService }).sessionDeletionService;
      spyOn(deletion, 'forceDeleteSession').mockResolvedValueOnce(false);

      expect(await h.manager.forceDeleteSession(session.id)).toBe(false);

      expect(keysOf(session.id)).toHaveLength(1);
    });
  });

  describe('a held worker that goes away', () => {
    async function expectWithdrawn(sessionId: string) {
      await until(async () => (await openTodos(sessionId)).length === 0);
      expect((await allTodos(sessionId)).map((todo) => todo.status)).toEqual(['withdrawn']);
    }

    it('deleting the worker ends its hold and withdraws its todo', async () => {
      const { session, workerId } = await held();
      const worker = internalAgent(session.id, workerId);
      const before = readLive.mock.calls.length;

      expect(await h.manager.deleteWorker(session.id, workerId)).toBe(true);
      await settle();

      expect(worker.postInjectionOutputWaiters.size).toBe(0);
      expect(readLive.mock.calls.length).toBe(before);
      await expectWithdrawn(session.id);
    });

    it('deleting the worker after its PTY exited still withdraws its todo', async () => {
      const { session, workerId, pty } = await held();
      await pty.simulateExit(0);
      await until(() => internalAgent(session.id, workerId).pty === null);
      expect(await openTodos(session.id)).toHaveLength(1);

      await h.manager.deleteWorker(session.id, workerId);

      await expectWithdrawn(session.id);
    });

    it('restarting it as an agent that is never held delivers what is stored and resolves its todo', async () => {
      const { session, workerId } = await held();
      const other = await registerOtherAgent();

      await h.manager.restartAgentWorker(session.id, workerId, 'fresh', other);
      await until(() => listeners(session.id, workerId) === 1);
      ready(ptyOf(session.id, workerId));

      await until(async () => (await openTodos(session.id)).length === 0);
      expect((await allTodos(session.id)).map((todo) => todo.status)).toEqual(['done']);
      expect(await rowsOf(session.id)).toHaveLength(0);
      await until(() => listeners(session.id, workerId) === 0);
    });

    it('restarting it as an embedded agent withdraws its todo', async () => {
      const { session, workerId } = await held();
      // The activation itself spawns a real process; only what the manager does after it is under test.
      const lifecycle = (h.manager as unknown as { workerLifecycleManager: WorkerLifecycleManager }).workerLifecycleManager;
      spyOn(lifecycle, 'restartAgentWorkerAsEmbedded').mockResolvedValue({ id: workerId } as Worker);

      await h.manager.restartAgentWorkerAsEmbedded(session.id, workerId, EMBEDDED_DEF.id);

      await expectWithdrawn(session.id);
    });
  });
});
