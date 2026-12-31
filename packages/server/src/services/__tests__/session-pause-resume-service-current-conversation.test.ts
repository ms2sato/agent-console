/**
 * A pause asks each agent worker which conversation it is in before it stops the
 * terminal, and a known answer becomes the stored id.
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
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { rootLogger } from '../../lib/logger.js';
import { resolveSpawnUsername } from '../resolve-spawn-username.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import type { SessionManager } from '../session-manager.js';
import type { CurrentConversation } from '../agents/current-conversation.js';

describe('SessionPauseResumeService: the current conversation', () => {
  installCurrentConversationHarness();

  describe('pause', () => {
    it('adopts a different id before the terminal is stopped, saves it, and the resume continues it', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      const ptyPid = worker.pty!.pid;
      let pausingWhenAsked = false;
      h.answer = async () => {
        pausingWhenAsked = manager.isPausing(sessionId);
        return known(LIVE_ID);
      };
      const idsAtKill: Array<string | null> = [];
      const workerManager = manager['workerManager'];
      const kill = workerManager.killWorker.bind(workerManager);
      spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
        if (target.type === 'agent') idsAtKill.push(target.sdkSessionId);
        await kill(target, id);
      });

      await manager.pauseSession(sessionId);

      expect(h.asked).toHaveLength(1);
      expect(h.asked[0]).toMatchObject({
        agentId: CLAUDE_CODE_AGENT_ID,
        sessionId,
        username: await resolveSpawnUsername(undefined, null),
        cwd: '/test/path',
        ptyPid,
      });
      expect(h.asked[0]!.worker).toBe(worker);
      expect(pausingWhenAsked).toBe(true);
      expect(idsAtKill).toEqual([LIVE_ID]);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);

      const spawned = ptyFactory.instances.length;
      await manager.resumeSession(sessionId);
      await settled(manager, sessionId);
      expect(typedInto(ptyFactory.instances[spawned]!)).toContain(`--resume '${LIVE_ID}'`);
      expect(h.asked).toHaveLength(1);
    });

    it.each(['unsupported', 'no-record', 'unreadable', 'elsewhere', 'refused'] as const)(
      'keeps the stored id on unknown (%s), reporting at most one line without the detail',
      async (reason) => {
        const { manager, sessionId, workerId, storedId } = await setup();
        h.answer = async () => ({ kind: 'unknown', reason, detail: '/home/alice/private' });
        const info = spyOn(rootLogger, 'info');
        try {
          await manager.pauseSession(sessionId);

          expect(h.asked).toHaveLength(1);
          expect(await savedId(sessionId, workerId)).toBe(storedId);
          const lines = info.mock.calls.map((call) => call[0] as object).filter((fields): boolean => 'reason' in fields);
          // An agent that cannot be asked is the ordinary case and is not reported.
          expect(lines).toEqual(reason === 'unsupported' ? [] : [{ sessionId, workerId, reason }]);
        } finally {
          info.mockRestore();
        }
      },
    );

    it('never writes over the fresh-start marker', async () => {
      const { manager, sessionId, workerId, worker } = await setup();
      worker.sdkSessionId = FRESH_START_SDK_SESSION_ID;

      await manager.pauseSession(sessionId);

      expect(await savedId(sessionId, workerId)).toBe(FRESH_START_SDK_SESSION_ID);
      expect(worker.sdkSessionId).toBe(FRESH_START_SDK_SESSION_ID);
      // Positive control: without the marker the same pause asks and adopts.
      await manager.resumeSession(sessionId);
      await settled(manager, sessionId);
      agentWorker(manager, sessionId, workerId).sdkSessionId = 'stored-again';
      await manager.pauseSession(sessionId);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    });

    it('writes nothing when the worker was replaced between question and answer', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup();
      const replacement = { ...worker };
      h.answer = async () => {
        manager['sessions'].get(sessionId)!.workers.set(workerId, replacement);
        return known(LIVE_ID);
      };

      await manager.pauseSession(sessionId);

      expect(h.asked).toHaveLength(1);
      expect(worker.sdkSessionId).toBe(storedId);
      expect(replacement.sdkSessionId).toBe(storedId);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });

    it('writes nothing when the terminal was replaced between question and answer', async () => {
      const { manager, sessionId, workerId, worker, storedId } = await setup();
      h.answer = async () => {
        // Another object that still drives the same mock, so that the stop completes.
        worker.pty = Object.create(worker.pty!) as MockPty;
        return known(LIVE_ID);
      };

      await manager.pauseSession(sessionId);

      expect(h.asked).toHaveLength(1);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });

    it('asks every agent worker that has a terminal, all before any is stopped', async () => {
      const { manager, sessionId, workerId } = await setup();
      const second = (await manager.createWorker(sessionId, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Second' }))!;
      await manager.createWorker(sessionId, { type: 'terminal', name: 'Shell' });
      await settled(manager, sessionId);
      const held = Promise.withResolvers<CurrentConversation>();
      h.answer = () => held.promise;
      const kill = spyOn(manager['workerManager'], 'killWorker');

      const pause = manager.pauseSession(sessionId);
      await until(() => h.asked.length === 2);
      expect(kill).not.toHaveBeenCalled();
      held.resolve(known(LIVE_ID));
      await pause;

      expect(h.asked).toHaveLength(2);
      expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
      expect(await savedId(sessionId, second.id)).toBe(LIVE_ID);
    });

    it('does not ask an agent worker without a terminal', async () => {
      const { manager, sessionId } = await setup();
      await manager.createWorker(sessionId, { type: 'agent', agentId: CLAUDE_CODE_AGENT_ID, name: 'Second' });
      await settled(manager, sessionId);
      await ptyFactory.instances.at(-1)!.simulateExit(0);
      await settled(manager, sessionId);
      h.asked = [];

      await manager.pauseSession(sessionId);

      expect(h.asked).toHaveLength(1);
    });

    it('completes and keeps the stored id when the reader is slower than its bound', async () => {
      const { createCurrentConversationReader } = await import('../agents/current-conversation.js');
      const reader = createCurrentConversationReader({
        // A shell that never reaches its sentinel and leaves when hung up.
        spawnPty: () => {
          const pty = new MockPty(1);
          pty.kill = () => queueMicrotask(() => void pty.simulateExit(0));
          return pty;
        },
        runAsUserImpl: () => new Promise<never>(() => {}),
        timeoutMs: 50,
      });
      const { manager, sessionId, workerId, storedId } = await setup(reader);

      expect((await manager.pauseSession(sessionId)).paused).toBe(true);

      expect(h.asked).toHaveLength(1);
      expect(await savedId(sessionId, workerId)).toBe(storedId);
    });
  });

  it('asks before clients are told that the session is paused', async () => {
    const { manager, sessionId } = await setup();
    const events: string[] = [];
    h.answer = async () => {
      events.push('asked');
      return known(LIVE_ID);
    };
    manager.setWebSocketCallbacks({
      notifySessionPaused: () => events.push('told'),
      stopWorkerWatching: () => {},
      broadcastToApp: () => {},
    } as unknown as Parameters<SessionManager['setWebSocketCallbacks']>[0]);

    await manager.pauseSession(sessionId);

    expect(events).toEqual(['asked', 'told']);
  });

  it('asks nothing at start, resume or server shutdown', async () => {
    const { manager, sessionId } = await setup();
    expect(h.asked).toHaveLength(0);
    await manager.pauseSession(sessionId);
    expect(h.asked).toHaveLength(1);
    await manager.resumeSession(sessionId);
    await settled(manager, sessionId);

    manager.dispose();
    await Bun.sleep(20);

    expect(h.asked).toHaveLength(1);
  });
});
