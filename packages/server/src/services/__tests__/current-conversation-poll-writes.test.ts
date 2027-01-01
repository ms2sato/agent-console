/**
 * The poll of the current conversation, run by a `SessionManager`: what it writes
 * when the session changes under a read, and what its failed reads log.
 */
import {
  installCurrentConversationHarness,
  h,
  setupPolled,
  typeInto,
  addWorker,
  agentWorker,
  settled,
  savedId,
  known,
  LIVE_ID,
  ptyFactory,
} from './current-conversation-harness.js';
import { describe, it, expect, beforeEach, afterEach, setSystemTime, spyOn } from 'bun:test';
import { rootLogger } from '../../lib/logger.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { CurrentConversation } from '../agents/current-conversation.js';

const T0 = Date.parse('2030-01-01T00:00:00Z');
const at = (seconds: number) => setSystemTime(new Date(T0 + seconds * 1000));
const NO_RECORD: CurrentConversation = { kind: 'unknown', reason: 'no-record' };

describe('CurrentConversationPoll: what it writes and logs', () => {
  installCurrentConversationHarness();
  beforeEach(() => void at(0));
  afterEach(() => void setSystemTime());

  /** A tick whose read is in flight; `release` answers it. Later questions find no record. */
  async function reading(late: CurrentConversation = known('late-conversation')) {
    const polled = await setupPolled();
    typeInto(polled.manager, polled.sessionId, polled.workerId);
    const called = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<CurrentConversation>();
    h.answer = () => {
      if (h.asked.length > 1) return Promise.resolve(NO_RECORD);
      called.resolve();
      return answer.promise;
    };
    at(60);
    const running = polled.tick();
    await called.promise;
    const release = async (answerWith: CurrentConversation = late) => {
      answer.resolve(answerWith);
      await running;
    };
    return { ...polled, release };
  }

  it('writes nothing to a session that is pausing', async () => {
    const { manager, sessionId, workerId, worker, storedId, release } = await reading();
    let idWhilePausing: string | null = null;
    h.answer = async () => {
      await release();
      idWhilePausing = worker.sdkSessionId;
      return NO_RECORD;
    };

    expect((await manager.pauseSession(sessionId, 'user')).paused).toBe(true);

    expect(idWhilePausing as string | null).toBe(storedId);
    expect(await savedId(sessionId, workerId)).toBe(storedId);
  });

  it('writes nothing to a worker a restart replaced', async () => {
    const { manager, sessionId, workerId, worker, storedId, release } = await reading();
    await manager.restartAgentWorker(sessionId, workerId, 'continue');
    await settled(manager, sessionId);

    await release();

    const replacement = agentWorker(manager, sessionId, workerId);
    expect(replacement).not.toBe(worker);
    expect(worker.sdkSessionId).toBe(storedId);
    expect(replacement.sdkSessionId).toBe(storedId);
    expect(await savedId(sessionId, workerId)).toBe(storedId);
  });

  it('drops its answer when the stored id changed during the read', async () => {
    const { manager, sessionId, workerId, storedId, release } = await reading();
    h.answer = async () => known('adopted-by-restart');
    const workerManager = manager['workerManager'];
    const kill = workerManager.killWorker.bind(workerManager);
    spyOn(workerManager, 'killWorker').mockImplementation(async (target, id) => {
      // The restart has adopted; the read that began before it answers only now.
      await release(known(storedId));
      await kill(target, id);
    });

    await manager.restartAgentWorker(sessionId, workerId, 'continue');
    await settled(manager, sessionId);

    expect(agentWorker(manager, sessionId, workerId).sdkSessionId).toBe('adopted-by-restart');
    expect(await savedId(sessionId, workerId)).toBe('adopted-by-restart');
  });

  it('writes nothing to a deleted session', async () => {
    const { manager, sessionId, worker, storedId, release } = await reading();
    expect(await manager.deleteSession(sessionId)).toBe(true);

    await release();

    expect(worker.sdkSessionId).toBe(storedId);
    expect(await h.sessionRepository.findById(sessionId)).toBeNull();
  });

  it('drops the answer in flight at dispose', async () => {
    const { manager, sessionId, workerId, worker, storedId, release } = await reading();
    manager.dispose();

    await release();

    expect(worker.sdkSessionId).toBe(storedId);
    expect(await savedId(sessionId, workerId)).toBe(storedId);
  });

  it.each(['conversion', 'deletion', 'resume', 'prepare', 'parameters'] as const)('neither reads nor applies while a %s holds the session', async (holder) => {
    const { manager, worker, storedId, release, tick } = await reading();
    const locks = manager['sessionPauseResumeService'];
    const held = spyOn(locks, 'peekLifecycleLockHolder').mockReturnValue(holder);
    await release();
    expect(worker.sdkSessionId).toBe(storedId);

    // The dropped answer left the worker due: no further input is needed.
    await tick();
    expect(h.asked).toHaveLength(1);

    held.mockRestore();
    await tick();
    expect(h.asked).toHaveLength(2);
  });

  it('neither reads nor applies while the session is being deleted', async () => {
    const { manager, worker, storedId, release, tick } = await reading();
    const deleting = spyOn(manager, 'isDeleting').mockReturnValue(true);
    await release();
    await tick();

    expect(worker.sdkSessionId).toBe(storedId);
    expect(h.asked).toHaveLength(1);
    deleting.mockRestore();
  });

  it('skips a worker removed while an earlier one was being read', async () => {
    const { manager, sessionId, workerId, tick } = await setupPolled();
    const secondId = await addWorker(manager, sessionId, 'agent');
    typeInto(manager, sessionId, workerId);
    typeInto(manager, sessionId, secondId);
    h.answer = async () => {
      await manager.deleteWorker(sessionId, secondId);
      return NO_RECORD;
    };

    await tick();

    expect(h.asked).toHaveLength(1);
  });

  // No operation takes a worker out of its session, or swaps its terminal, without
  // clearing the terminal first; the two checks are pinned by doing it by hand.
  it('skips a worker that is no longer in its session, terminal or not', async () => {
    const { manager, sessionId, workerId, tick } = await setupPolled();
    const secondId = await addWorker(manager, sessionId, 'agent');
    typeInto(manager, sessionId, workerId);
    typeInto(manager, sessionId, secondId);
    h.answer = async () => {
      manager['sessions'].get(sessionId)!.workers.delete(secondId);
      return NO_RECORD;
    };

    await tick();

    expect(h.asked).toHaveLength(1);
  });

  it('drops an answer about a terminal the worker no longer has, and stays due', async () => {
    const { worker, release, tick } = await reading(NO_RECORD);
    worker.pty = ptyFactory.provider.spawn('sh', [], { name: 'xterm', cols: 120, rows: 30, cwd: '/test/path', env: {} });
    h.answer = async () => NO_RECORD;
    await release();

    await tick();

    expect(h.asked).toHaveLength(2);
  });

  it('saves at the next tick an id whose save failed, without asking again', async () => {
    const { manager, sessionId, workerId, worker, storedId, tick } = await setupPolled();
    typeInto(manager, sessionId, workerId);
    const save = spyOn(h.sessionRepository, 'save').mockRejectedValueOnce(new Error('disk full'));
    at(60);
    await tick();
    expect(worker.sdkSessionId).toBe(LIVE_ID);
    expect(await savedId(sessionId, workerId)).toBe(storedId);

    at(120);
    await tick();
    expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);

    at(180);
    await tick();
    expect(h.asked).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(2);
    save.mockRestore();
  });

  it('saves a failed id again after the terminal has ended', async () => {
    const { manager, sessionId, workerId, worker, storedId, tick } = await setupPolled();
    typeInto(manager, sessionId, workerId);
    // Neither the poll's save nor the one the exit makes succeeds.
    const save = spyOn(h.sessionRepository, 'save').mockRejectedValue(new Error('disk full'));
    at(60);
    await tick();
    await (worker.pty as MockPty).simulateExit(0);
    await settled(manager, sessionId);
    expect(worker.pty).toBeNull();
    save.mockRestore();
    expect(await savedId(sessionId, workerId)).toBe(storedId);

    at(120);
    await tick();

    expect(await savedId(sessionId, workerId)).toBe(LIVE_ID);
    expect(h.asked).toHaveLength(1);
  });

  it('starts no read while the session is pausing', async () => {
    const { manager, sessionId, workerId, tick } = await setupPolled();
    typeInto(manager, sessionId, workerId);
    h.answer = async () => {
      // The pause's own question; a tick runs inside it.
      if (h.asked.length === 1) await tick();
      return NO_RECORD;
    };

    expect((await manager.pauseSession(sessionId, 'user')).paused).toBe(true);

    expect(h.asked).toHaveLength(1);
  });

  it('logs an unknown answer only when its reason changes', async () => {
    const { manager, sessionId, workerId, tick } = await setupPolled();
    const info = spyOn(rootLogger, 'info');
    let answer: CurrentConversation = { kind: 'unknown', reason: 'refused' };
    h.answer = async () => answer;
    let seconds = 0;
    const round = async () => {
      info.mockClear();
      typeInto(manager, sessionId, workerId);
      at((seconds += 60));
      await tick();
      return info.mock.calls.flatMap((call) => {
        const fields = call[0] as { reason?: string };
        return fields.reason ? [fields.reason] : [];
      });
    };
    try {
      expect(await round()).toEqual(['refused']);
      expect(await round()).toEqual([]);
      answer = NO_RECORD;
      expect(await round()).toEqual(['no-record']);
      answer = known(LIVE_ID);
      expect(await round()).toEqual([]);
      answer = NO_RECORD;
      expect(await round()).toEqual(['no-record']);
    } finally {
      info.mockRestore();
    }
  });

  it('asks no further worker once disposed during a tick', async () => {
    const polled = await setupPolled();
    const secondId = await addWorker(polled.manager, polled.sessionId, 'agent');
    typeInto(polled.manager, polled.sessionId, polled.workerId);
    typeInto(polled.manager, polled.sessionId, secondId);
    h.answer = async () => {
      polled.manager.dispose();
      return NO_RECORD;
    };
    at(60);

    await polled.tick();

    expect(h.asked).toHaveLength(1);
  });

  describe('warnings of failed reads', () => {
    it('allows one per worker and reason until a read succeeds', async () => {
      const { manager, sessionId, workerId, worker, tick } = await setupPolled();
      const secondId = await addWorker(manager, sessionId, 'agent');
      const firstPid = worker.pty!.pid;
      let failure: string | null = 'exit code 1';
      let warned: string[] = [];
      h.answer = async (question) => {
        if (failure === null) return known(LIVE_ID);
        const name = question.ptyPid === firstPid ? 'first' : 'second';
        if (question.shouldWarn?.(failure) ?? true) warned.push(name);
        return { kind: 'unknown', reason: 'unreadable', detail: failure };
      };
      let seconds = 0;
      const round = async () => {
        warned = [];
        typeInto(manager, sessionId, workerId);
        typeInto(manager, sessionId, secondId);
        at((seconds += 60));
        await tick();
        return warned.sort();
      };

      expect(await round()).toEqual(['first', 'second']);
      expect(await round()).toEqual([]);
      failure = 'timed out';
      expect(await round()).toEqual(['first', 'second']);
      failure = null;
      await round();
      failure = 'timed out';
      expect(await round()).toEqual(['first', 'second']);
    });
  });
});
