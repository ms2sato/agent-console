/**
 * The window of a restart: from just before the old PTY of a held-kind worker is
 * killed until the restart path has decided whether the new CLI is held. Each
 * test stops the restart on a promise it controls and acts inside the window.
 */
import { describe, it, expect, spyOn } from 'bun:test';
import {
  h,
  EMBEDDED_DEF,
  registerOtherAgent,
  installConversionHoldHarness,
  readLive,
  LIVE,
  conversionParams,
  timerParams,
  sleep,
  settle,
  until,
  rowsOf,
  openTodos,
  allTodos,
  internalAgent,
  ptyOf,
  listeners,
  ready,
  createSession,
  workerOfType,
  held,
  canLook,
  beforeClose,
} from './conversion-hold-harness.js';
import { rootLogger } from '../../lib/logger.js';
import { getDatabase } from '../../database/connection.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type { DeferredWorkerNotificationRepository } from '../../repositories/deferred-worker-notification-repository.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { PtyNotificationParams } from '../../lib/pty-notification.js';
import type { WorkerLifecycleManager } from '../worker-lifecycle-manager.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { CONVERSION_HOLD_REFUSAL } from '../conversion-trust-hold.js';

/** The pause the harness puts between two things typed into a terminal. */
const SETTLE_MS = 200;

interface HoldState {
  restarting?: Map<string, unknown>;
  isHeld(sessionId: string, workerId: string): boolean;
  mustGateAgain(sessionId: string, workerId: string): boolean;
}
const holdState = () => (h.manager as unknown as { conversionHolds: HoldState }).conversionHolds;
/** -1 where there is no mark state at all, so that "empty" cannot pass for want of it. */
const marks = () => holdState().restarting?.size ?? -1;

const message = (summary: string): PtyNotificationParams => ({
  kind: 'internal-message',
  tag: 'internal:message',
  fields: { source: 'session', from: 'another', summary, path: '/m.md' },
  intent: 'triage',
});

/** What the server typed as a notification or digest (not the spawn command, not an Enter). */
const notices = (pty: MockPty) => pty.writtenData.filter((data) => data.includes('[internal:'));
/** Without the time it was typed at, the only thing two deliveries of one notification differ in. */
const untimed = (texts: string[]) => texts.map((text) => text.replace(/timestamp=\S+/, 'timestamp=*'));
const occurrences = (ptys: MockPty[], text: string) => ptys.flatMap(notices).join('').split(text).length - 1;

/**
 * Where a restart is stopped: before the new terminal exists, or once it is the
 * session's worker.
 */
const POINTS = ['before the new terminal exists', 'with the new terminal in the session'] as const;
type Point = (typeof POINTS)[number];

type Blockable = Record<'getRepositoryEnvVars' | 'persistSession', (...args: unknown[]) => Promise<unknown>>;

/** Restart the worker and stop it at `point`. `release` lets it go on, or fail. */
async function restartStopped(point: Point, sessionId: string, workerId: string, agentId?: string) {
  const oldPty = internalAgent(sessionId, workerId).pty as MockPty;
  const manager = h.manager as unknown as Blockable;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let stopped = false;
  const stopOnce = (method: keyof Blockable, when: () => boolean) => {
    const original = manager[method].bind(h.manager);
    spyOn(manager, method).mockImplementation(async (...args: unknown[]) => {
      if (!stopped && when()) {
        stopped = true;
        reached.resolve();
        await gate.promise;
      }
      return original(...args);
    });
  };
  if (point === 'before the new terminal exists') {
    stopOnce('getRepositoryEnvVars', () => true);
  } else {
    stopOnce('persistSession', () => {
      const pty = internalAgent(sessionId, workerId).pty;
      return pty !== null && pty !== oldPty;
    });
  }
  const restart = h.manager.restartAgentWorker(sessionId, workerId, 'fresh', agentId);
  restart.catch(() => {});
  beforeClose.push(() => {
    gate.resolve();
    return restart;
  });
  await reached.promise;
  return {
    oldPty,
    restart,
    release: () => gate.resolve(),
    fail: (error: Error) => gate.reject(error),
  };
}

/** Keep every settle pause open until the test ends it. */
function stopSettlePauses() {
  const waiting: Array<() => void> = [];
  const original = globalThis.setTimeout;
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
    if (ms !== SETTLE_MS) return original(run, ms);
    waiting.push(run);
    return original(() => {}, 0);
  }) as typeof setTimeout);
  return {
    waiting,
    next: () => waiting.shift()!(),
    restore: () => spy.mockRestore(),
  };
}

/** Wait for the new CLI to be listened to, then let it print enough to be ready. */
async function becomeReady(sessionId: string, workerId: string, waiters: number) {
  await until(() => listeners(sessionId, workerId) >= waiters);
  ready(ptyOf(sessionId, workerId));
}

/** A held restart, taken through to the release of its new hold. */
async function releaseNewHold(sessionId: string, workerId: string) {
  h.record = LIVE;
  // The new hold's listener and the readiness wait.
  await becomeReady(sessionId, workerId, 2);
  await until(async () => (await rowsOf(sessionId)).length === 0);
  await settle();
}

async function insertRow(sessionId: string, workerId: string, params: PtyNotificationParams) {
  await new SqliteDeferredWorkerNotificationRepository(getDatabase()).insert(
    {
      id: crypto.randomUUID(),
      sessionId,
      workerId,
      kind: params.kind,
      sourceId: null,
      paramsJson: JSON.stringify(params),
      replyToSessionId: null,
      createdAt: new Date().toISOString(),
    },
    100,
    'session-conversion',
  );
}

/** A live converted session with the completion message stored and no hold. */
async function storedNotHeld() {
  const session = await createSession();
  const workerId = workerOfType(session, 'agent').id;
  await insertRow(session.id, workerId, conversionParams());
  return { session, workerId };
}

/** A session the gate may apply to, with nothing that makes it apply to this worker. */
async function sharedWithoutConversion() {
  const session = await createSession();
  const workerId = workerOfType(session, 'agent').id;
  return { session, workerId };
}

describe('SessionManager: the restart window of the conversion hold', () => {
  installConversionHoldHarness();

  const gated = [
    ['a held worker', held],
    ['a worker with a stored conversion message and no hold', storedNotHeld],
  ] as const;

  for (const [who, setup] of gated) {
    for (const point of POINTS) {
      it(`${who}: a notification delivered ${point} is stored, not typed, and delivered once on release`, async () => {
        const { session, workerId } = await setup();
        const { oldPty, restart, release } = await restartStopped(point, session.id, workerId);

        const delivered = await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('INSIDE'));
        const current = internalAgent(session.id, workerId).pty as MockPty | null;

        expect(delivered).toEqual({ ok: true, deferred: true });
        expect(occurrences([oldPty], 'INSIDE')).toBe(0);
        if (current) expect(occurrences([current], 'INSIDE')).toBe(0);
        expect(marks()).toBe(1);

        release();
        await restart;
        await releaseNewHold(session.id, workerId);
        const newPty = ptyOf(session.id, workerId);

        expect(occurrences([oldPty, newPty], 'action=INSIDE')).toBe(1);
        const all = notices(newPty).join('');
        expect(all.indexOf('CONVERSION-NOTICE')).toBeGreaterThanOrEqual(0);
        expect(all.indexOf('CONVERSION-NOTICE')).toBeLessThan(all.indexOf('action=INSIDE'));
        expect(marks()).toBe(0);
      });

      it(`${who}: a composer send ${point} is refused`, async () => {
        const { session, workerId } = await setup();
        const { oldPty, restart, release } = await restartStopped(point, session.id, workerId);

        await expect(h.manager.sendMessage(session.id, null, workerId, 'hello there')).rejects.toThrow(
          CONVERSION_HOLD_REFUSAL,
        );
        expect(oldPty.writtenData.join('')).not.toContain('hello there');

        release();
        await restart;
        await releaseNewHold(session.id, workerId);
        expect(ptyOf(session.id, workerId).writtenData.join('')).not.toContain('hello there');
        expect(marks()).toBe(0);
      });
    }
  }

  it('drops a response echo inside the window with the usual warn', async () => {
    const { session, workerId } = await held();
    const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
    const warn = spyOn(rootLogger, 'warn');
    warn.mockClear();
    try {
      expect(h.manager.writePtyData(session.id, workerId, 'echo-inside')).toBe(false);
      expect(h.manager.injectPtyMessage(session.id, workerId, 'echo-inside')).toBe(false);
      expect(ptyOf(session.id, workerId).writtenData.join('')).not.toContain('echo-inside');
      const dropped = warn.mock.calls.filter((call) => String(call[1]).startsWith('Dropped a response echo'));
      expect(dropped).toHaveLength(2);
      expect(dropped[0][0]).toMatchObject({ sessionId: session.id, workerId, bytes: 11 });
    } finally {
      warn.mockRestore();
    }

    release();
    await restart;
    await releaseNewHold(session.id, workerId);
    expect(marks()).toBe(0);
  });

  it('a restart that throws after the kill leaves no mark, keeps the rows, and gates the worker again', async () => {
    const { session, workerId } = await held();
    const { restart, fail } = await restartStopped(POINTS[0], session.id, workerId);
    await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('INSIDE'));

    fail(new Error('spawn failed'));
    await expect(restart).rejects.toThrow('spawn failed');

    const rows = (await rowsOf(session.id)).map((row) => row.paramsJson).join('');
    expect(rows).toContain('CONVERSION-NOTICE');
    expect(rows).toContain('INSIDE');
    expect(marks()).toBe(0);
    expect(holdState().mustGateAgain(session.id, workerId)).toBe(true);
  });

  it('deleting the worker inside the window leaves no mark', async () => {
    const { session, workerId } = await held();
    const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
    expect(marks()).toBe(1);

    await h.manager.deleteWorker(session.id, workerId);

    expect(marks()).toBe(0);
    release();
    await restart;
    await settle();
    expect(marks()).toBe(0);
    expect(holdState().mustGateAgain(session.id, workerId)).toBe(false);
  });

  it('deleting the session inside the window leaves nothing remembered', async () => {
    const { session, workerId } = await held();
    const { restart, release } = await restartStopped(POINTS[0], session.id, workerId);
    expect(marks()).toBe(1);

    expect(await h.manager.deleteSession(session.id)).toBe(true);

    expect(marks()).toBe(0);
    release();
    // The new terminal is refused for a session being deleted.
    await expect(restart).rejects.toThrow('is being deleted');
    expect(marks()).toBe(0);
    expect(holdState().mustGateAgain(session.id, workerId)).toBe(false);
  });

  it('server shutdown inside the window leaves no mark', async () => {
    const { session, workerId } = await held();
    const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
    expect(marks()).toBe(1);

    h.manager.disposeConversionHolds();

    expect(marks()).toBe(0);
    release();
    await restart;
    await settle();
    expect(marks()).toBe(0);
    expect(await rowsOf(session.id)).toHaveLength(1);
  });

  describe('a store still in flight when the restart path decides', () => {
    /** Stop the next insert until the test lets it finish. */
    function stopNextInsert() {
      const repository = (h.manager as unknown as { deferredNotificationRepository: DeferredWorkerNotificationRepository })
        .deferredNotificationRepository;
      const insert = repository.insert.bind(repository);
      const gate = Promise.withResolvers<void>();
      spyOn(repository, 'insert').mockImplementationOnce((...args: Parameters<typeof insert>) => {
        const blocked = gate.promise.then(() => insert(...args));
        beforeClose.push(() => {
          gate.resolve();
          return blocked;
        });
        return blocked;
      });
      return () => gate.resolve();
    }

    it('is waited for by the new hold', async () => {
      const { session, workerId } = await held();
      const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
      const finishInsert = stopNextInsert();
      const delivered = h.manager.deliverWorkerNotification(session.id, workerId, timerParams('SLOW'));

      release();
      await restart;
      await releaseNewHold(session.id, workerId);
      // Everything stored was typed and its pause is over: only the store on its way keeps the hold open.
      await sleep(SETTLE_MS * 2);
      expect(h.manager.writePtyData(session.id, workerId, 'x')).toBe(false);

      finishInsert();
      await delivered;
      await until(async () => (await rowsOf(session.id)).length === 0);
      await settle();
      expect(occurrences([ptyOf(session.id, workerId)], 'action=SLOW')).toBe(1);
      expect(marks()).toBe(0);
    });

    it('is waited for before the replay of an ungated restart ends', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
      const finishInsert = stopNextInsert();
      const delivered = h.manager.deliverWorkerNotification(session.id, workerId, timerParams('SLOW'));

      release();
      await restart;
      await becomeReady(session.id, workerId, 1);
      await settle();
      expect(marks()).toBe(1);

      finishInsert();
      await delivered;
      await until(() => marks() === 0);
      expect(occurrences([ptyOf(session.id, workerId)], 'action=SLOW')).toBe(1);
      expect(await rowsOf(session.id)).toHaveLength(0);
    });

    it('is still waited for after a second restart replaces the mark', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
      const finishInsert = stopNextInsert();
      const delivered = h.manager.deliverWorkerNotification(session.id, workerId, timerParams('SLOW'));
      release();
      await restart;

      await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
      await becomeReady(session.id, workerId, 1);
      await settle();
      expect(marks()).toBe(1);

      finishInsert();
      await delivered;
      await until(() => marks() === 0);
      expect(occurrences([ptyOf(session.id, workerId)], 'action=SLOW')).toBe(1);
      expect(await rowsOf(session.id)).toHaveLength(0);
    });
  });

  describe('a second restart that stops before its kill, while the first is still replaying', () => {
    const secondRestarts = [
      [
        'names an unknown agent',
        async (sessionId: string, workerId: string) => {
          expect(await h.manager.restartAgentWorker(sessionId, workerId, 'fresh', 'no-such-agent')).toBeNull();
        },
      ],
      [
        'fails to rename the branch',
        async (sessionId: string, workerId: string) => {
          const lifecycle = (h.manager as unknown as { workerLifecycleManager: object }).workerLifecycleManager;
          spyOn(
            lifecycle as { renameSessionBranchIfRequested: () => Promise<boolean> },
            'renameSessionBranchIfRequested',
          ).mockRejectedValueOnce(new Error('rename failed'));
          await expect(
            h.manager.restartAgentWorker(sessionId, workerId, 'fresh', undefined, 'other-branch'),
          ).rejects.toThrow('rename failed');
        },
      ],
    ] as const;

    for (const [how, secondRestart] of secondRestarts) {
      it(`leaves the first restart's replay alone when it ${how}`, async () => {
        const { session, workerId } = await sharedWithoutConversion();
        const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
        await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('ONE'));
        release();
        await restart;
        await until(() => listeners(session.id, workerId) === 1);

        await secondRestart(session.id, workerId);
        expect(marks()).toBe(1);

        ready(ptyOf(session.id, workerId));
        await until(() => marks() === 0);
        expect(occurrences([ptyOf(session.id, workerId)], 'action=ONE')).toBe(1);
        expect(await rowsOf(session.id)).toHaveLength(0);
      });
    }
  });

  describe('a second restart that kills while the first flush is deciding', () => {
    /** Keep the next call of the gate's lookup open until the test ends it. */
    const lookups = {
      'reading the stored rows': () => {
        const repository = (h.manager as unknown as { deferredNotificationRepository: DeferredWorkerNotificationRepository })
          .deferredNotificationRepository;
        const list = repository.listBySession.bind(repository);
        const gate = Promise.withResolvers<void>();
        const reached = Promise.withResolvers<void>();
        spyOn(repository, 'listBySession').mockImplementationOnce((sessionId: string) => {
          reached.resolve();
          const blocked = gate.promise.then(() => list(sessionId));
          beforeClose.push(() => {
            gate.resolve();
            return blocked;
          });
          return blocked;
        });
        return { reached: reached.promise, open: () => gate.resolve() };
      },
      'asking whether the host can look': () => {
        const gate = Promise.withResolvers<boolean>();
        const reached = Promise.withResolvers<void>();
        canLook.mockImplementationOnce(() => {
          reached.resolve();
          return gate.promise;
        });
        beforeClose.push(async () => gate.resolve(true));
        return { reached: reached.promise, open: () => gate.resolve(true) };
      },
    };

    /** The second restart's window still holds back, and what arrived in it is delivered once. */
    async function expectWindowIntact(sessionId: string, workerId: string) {
      expect(marks()).toBe(1);
      expect(await h.manager.deliverWorkerNotification(sessionId, workerId, timerParams('INSIDE'))).toEqual({
        ok: true,
        deferred: true,
      });
      await expect(h.manager.sendMessage(sessionId, null, workerId, 'too early')).rejects.toThrow(
        CONVERSION_HOLD_REFUSAL,
      );
    }

    for (const [where, stopLookup] of Object.entries(lookups)) {
      it(`leaves the second restart's mark alone when the first was ${where}`, async () => {
        const { session, workerId } = await storedNotHeld();
        const lookup = stopLookup();
        await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
        await lookup.reached;
        const second = await restartStopped(POINTS[0], session.id, workerId);

        lookup.open();
        await settle();
        await expectWindowIntact(session.id, workerId);

        second.release();
        await second.restart;
        await releaseNewHold(session.id, workerId);
        expect(occurrences([ptyOf(session.id, workerId)], 'action=INSIDE')).toBe(1);
        expect(marks()).toBe(0);
      });
    }

    const lateFlushes = [
      ['the gate applies', storedNotHeld],
      ['the gate does not apply', sharedWithoutConversion],
    ] as const;

    for (const [when, setup] of lateFlushes) {
      it(`leaves the second restart's mark alone when the first flush starts after it, and ${when}`, async () => {
        const { session, workerId } = await setup();
        const first = await restartStopped(POINTS[1], session.id, workerId);
        const second = await restartStopped(POINTS[0], session.id, workerId);

        first.release();
        await first.restart;
        await settle();
        await expectWindowIntact(session.id, workerId);

        second.release();
        await second.restart;
        if (setup === storedNotHeld) {
          await releaseNewHold(session.id, workerId);
        } else {
          await becomeReady(session.id, workerId, 1);
          await until(() => marks() === 0);
        }
        expect(occurrences([ptyOf(session.id, workerId)], 'action=INSIDE')).toBe(1);
        expect(marks()).toBe(0);
      });
    }

    it('takes over the mark of an earlier restart that switched to an agent that is never gated', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const other = await registerOtherAgent();
      await h.manager.restartAgentWorker(session.id, workerId, 'fresh', other);
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('ONE'));

      await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
      await becomeReady(session.id, workerId, 1);

      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => marks() === 0);
      expect(occurrences([ptyOf(session.id, workerId)], 'action=ONE')).toBe(1);
    });
  });

  describe('a second restart that is over before the first installs its worker', () => {
    /**
     * The first restart's worker, the live one, is held and gets what is stored once.
     *
     * Reach, measured by mutating the hold and running these four tests:
     * - `isHeld` returns false: the `isHeld` assertion fails in both
     *   "went to a hold" tests and in "failed after its kill"; the replay test
     *   fails one line earlier, at the listener wait.
     * - `isHeld` is keyed by worker id, so it does not say which worker the hold
     *   is on. With the flush standing down whenever its mark is gone, it still
     *   passes in both "went to a hold" tests (the second restart's hold answers);
     *   the listener wait on the live worker is what fails there.
     * - nothing stored (deferred assertion disabled): the 'action=LATE' line
     *   fails in all four.
     * - nothing refused (refusal assertion disabled): the 'too early' line fails
     *   in all four.
     * - stored rows typed when the hold is created: the `storedEarlier` line
     *   fails in "failed after its kill", the one test that passes it.
     */
    async function expectLiveWorkerGated(
      sessionId: string,
      workerId: string,
      first: Awaited<ReturnType<typeof restartStopped>>,
      storedEarlier: string[] = [],
    ) {
      first.release();
      await first.restart;
      await until(() => listeners(sessionId, workerId) >= 1);
      expect(holdState().isHeld(sessionId, workerId)).toBe(true);
      expect(await h.manager.deliverWorkerNotification(sessionId, workerId, timerParams('LATE'))).toEqual({
        ok: true,
        deferred: true,
      });
      await expect(h.manager.sendMessage(sessionId, null, workerId, 'too early')).rejects.toThrow(
        CONVERSION_HOLD_REFUSAL,
      );
      const beforeRelease = ptyOf(sessionId, workerId).writtenData.join('');
      expect(beforeRelease).not.toContain('action=LATE');
      expect(beforeRelease).not.toContain('too early');
      for (const text of storedEarlier) expect(beforeRelease).not.toContain(text);
      await releaseNewHold(sessionId, workerId);
      expect(occurrences([ptyOf(sessionId, workerId)], 'action=LATE')).toBe(1);
      expect(marks()).toBe(0);
    }

    for (const [who, setup] of gated) {
      it(`${who}: gates the live worker when the second restart's mark went to a hold`, async () => {
        const { session, workerId } = await setup();
        const first = await restartStopped(POINTS[0], session.id, workerId);
        await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
        await until(() => marks() === 0);

        await expectLiveWorkerGated(session.id, workerId, first);
      });
    }

    it("gates the live worker when the second restart's mark ended in a replay", async () => {
      const { session, workerId } = await held();
      const other = await registerOtherAgent();
      const first = await restartStopped(POINTS[0], session.id, workerId);
      await h.manager.restartAgentWorker(session.id, workerId, 'fresh', other);
      await becomeReady(session.id, workerId, 1);
      await until(async () => (await rowsOf(session.id)).length === 0);
      await until(() => marks() === 0);

      await expectLiveWorkerGated(session.id, workerId, first);
    });

    it('gates the live worker when the second restart failed after its kill', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const first = await restartStopped(POINTS[0], session.id, workerId);
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('ONE'));
      spyOn(h.manager as unknown as Blockable, 'getRepositoryEnvVars').mockRejectedValueOnce(new Error('spawn failed'));
      await expect(h.manager.restartAgentWorker(session.id, workerId, 'fresh')).rejects.toThrow('spawn failed');
      expect(marks()).toBe(0);

      await expectLiveWorkerGated(session.id, workerId, first, ['action=ONE']);
      expect(occurrences([ptyOf(session.id, workerId)], 'action=ONE')).toBe(1);
    });
  });

  describe('a restart the gate does not apply to, in a session it may apply to', () => {
    it('replays what was stored, in order and as sent, with a pause after each', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('ONE'));
      await h.manager.deliverWorkerNotification(session.id, workerId, message('TWO'));
      await expect(h.manager.sendMessage(session.id, null, workerId, 'too early')).rejects.toThrow(
        CONVERSION_HOLD_REFUSAL,
      );
      expect(h.manager.writePtyData(session.id, workerId, 'echo-early')).toBe(false);
      const pty = ptyOf(session.id, workerId);
      const pauses = stopSettlePauses();
      try {
        release();
        await restart;
        await until(() => listeners(session.id, workerId) === 1);
        expect(notices(pty)).toEqual([]);
        // Decided: what a person or a process response sends is typed again.
        expect(await h.manager.sendMessage(session.id, null, workerId, 'typed after the decision')).not.toBeNull();
        expect(h.manager.writePtyData(session.id, workerId, 'echo-late')).toBe(true);
        expect(pty.writtenData.join('')).toContain('typed after the decision');
        expect(pty.writtenData.join('')).toContain('echo-late');

        ready(pty);
        await until(() => pauses.waiting.length === 1);
        expect(notices(pty)).toHaveLength(1);
        expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('THREE'))).toEqual({
          ok: true,
          deferred: true,
        });
        pauses.next();
        await until(() => pauses.waiting.length === 1);
        expect(notices(pty)).toHaveLength(2);
        pauses.next();
        await until(() => pauses.waiting.length === 1);
        expect(notices(pty)).toHaveLength(3);
        expect(marks()).toBe(1);
        pauses.next();
        await until(() => marks() === 0);
      } finally {
        pauses.restore();
      }

      const replayed = [...notices(pty)];
      expect(await rowsOf(session.id)).toHaveLength(0);
      expect(readLive).not.toHaveBeenCalled();
      for (const params of [timerParams('ONE'), message('TWO'), timerParams('THREE')]) {
        await h.manager.deliverWorkerNotification(session.id, workerId, params);
      }
      expect(untimed(replayed)).toEqual(untimed(notices(pty).slice(3)));
      expect(pty.writtenData.join('')).not.toContain('too early');
      expect(pty.writtenData.join('')).not.toContain('echo-early');
    });

    it('keeps the rows, and gates the worker again, when the new terminal is gone before the replay', async () => {
      const { session, workerId } = await sharedWithoutConversion();
      const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
      await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('ONE'));
      release();
      await restart;
      await until(() => listeners(session.id, workerId) === 1);
      const pty = ptyOf(session.id, workerId);

      await pty.simulateExit(0);

      await until(() => marks() === 0);
      expect(await rowsOf(session.id)).toHaveLength(1);
      expect(notices(pty)).toEqual([]);
      expect(holdState().mustGateAgain(session.id, workerId)).toBe(true);
    });
  });

  it('a held worker restarted with another agent is delivered what is stored, and its todo is resolved', async () => {
    const { session, workerId } = await held();
    const other = await registerOtherAgent();
    const { restart, release } = await restartStopped(POINTS[1], session.id, workerId, other);
    await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('INSIDE'));
    release();
    await restart;
    await until(() => listeners(session.id, workerId) === 1);
    await settle();
    // Nothing is typed before the new CLI is ready.
    expect(notices(ptyOf(session.id, workerId))).toEqual([]);
    ready(ptyOf(session.id, workerId));
    await until(async () => (await rowsOf(session.id)).length === 0);
    await until(async () => (await openTodos(session.id)).length === 0);
    await settle();

    const typedNotices = notices(ptyOf(session.id, workerId));
    expect(typedNotices).toHaveLength(2);
    expect(typedNotices[0]).toContain('CONVERSION-NOTICE');
    expect(typedNotices[0]).not.toContain('paused-digest');
    expect(typedNotices[1]).toContain('action=INSIDE');
    expect((await allTodos(session.id)).map((todo) => todo.status)).toEqual(['done']);
    expect(holdState().mustGateAgain(session.id, workerId)).toBe(false);
    expect(marks()).toBe(0);
  });

  // What happens to the stored rows of a held worker that becomes an embedded
  // agent: no mark, and they stay until the next resume delivers them.
  it('a held worker restarted as an embedded agent keeps its stored rows until the next resume', async () => {
    const { session, workerId } = await held();
    const lifecycle = (h.manager as unknown as { workerLifecycleManager: WorkerLifecycleManager }).workerLifecycleManager;
    const deps = (lifecycle as unknown as { deps: { activateEmbeddedAgentWorker: () => Promise<void> } }).deps;
    spyOn(deps, 'activateEmbeddedAgentWorker').mockResolvedValue(undefined);
    const notify = spyOn(h.manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({ ok: true } as never);

    await h.manager.restartAgentWorkerAsEmbedded(session.id, workerId, EMBEDDED_DEF.id);
    await settle();
    expect(h.manager.getWorker(session.id, workerId)!.type).toBe('embedded-agent');
    expect(await rowsOf(session.id)).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();

    await h.manager.pauseSession(session.id);
    await h.manager.resumeSession(session.id);

    await until(async () => (await rowsOf(session.id)).length === 0);
    await until(() => notify.mock.calls.length === 1);
    expect(JSON.stringify(notify.mock.calls[0])).toContain('CONVERSION-NOTICE');
  });

  it('a session the gate cannot apply to is typed into during a restart exactly as without one', async () => {
    const session = await createSession({ createdBy: h.ownerId });
    const workerId = workerOfType(session, 'agent').id;
    const { restart, release } = await restartStopped(POINTS[1], session.id, workerId);
    const pty = ptyOf(session.id, workerId);

    expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('INSIDE'))).toEqual({ ok: true });
    const inside = notices(pty);
    expect(holdState().restarting?.size ?? 0).toBe(0);
    release();
    await restart;
    await settle();
    await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('INSIDE'));

    expect(inside).toHaveLength(1);
    expect(untimed(notices(pty))).toEqual(untimed([inside[0], inside[0]]));
    expect(await rowsOf(session.id)).toHaveLength(0);
    expect(readLive).not.toHaveBeenCalled();
  });
});

describe('SessionManager: the restart gate of a worker that was never held', () => {
  installConversionHoldHarness();

  it("gates it while a sibling's conversion message is stored in a shared session", async () => {
    const { session, workerId: siblingId } = await held();
    const added = (await h.manager.createWorker(session.id, {
      type: 'agent',
      agentId: CLAUDE_CODE_AGENT_ID,
      name: 'Claude 2',
    }))!;
    expect(holdState().mustGateAgain(session.id, added.id)).toBe(false);
    expect((await rowsOf(session.id)).map((row) => row.workerId)).toEqual([siblingId]);

    await h.manager.restartAgentWorker(session.id, added.id, 'fresh');
    const pty = ptyOf(session.id, added.id);
    ready(pty);
    await until(() => holdState().isHeld(session.id, added.id));
    await settle();

    expect(await h.manager.deliverWorkerNotification(session.id, added.id, timerParams('AFTER'))).toEqual({
      ok: true,
      deferred: true,
    });
    expect(notices(pty)).toEqual([]);
  });

  it('does not gate it in a personal session for a message stored for another worker', async () => {
    const session = await createSession({ createdBy: h.ownerId });
    const workerId = workerOfType(session, 'agent').id;
    const another = (await h.manager.createWorker(session.id, {
      type: 'agent',
      agentId: CLAUDE_CODE_AGENT_ID,
      name: 'Claude 2',
    }))!;
    await new SqliteDeferredWorkerNotificationRepository(getDatabase()).insert(
      {
        id: crypto.randomUUID(),
        sessionId: session.id,
        workerId: another.id,
        kind: 'internal-message',
        sourceId: '/messages/conversion.md',
        paramsJson: JSON.stringify(conversionParams()),
        replyToSessionId: null,
        createdAt: new Date().toISOString(),
      },
      100,
    );

    await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
    const pty = ptyOf(session.id, workerId);
    ready(pty);
    await settle();

    expect(holdState().isHeld(session.id, workerId)).toBe(false);
    expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('AFTER'))).toEqual({ ok: true });
    expect(notices(pty)).toHaveLength(1);
  });
});
