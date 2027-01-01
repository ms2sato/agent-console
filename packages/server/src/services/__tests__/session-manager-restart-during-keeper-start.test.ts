/**
 * Topic-split test for `SessionManager`: a restart asked for from outside (the
 * `restart_agent` tool's call) against the managed-session keeper's own start of
 * the same worker, and what such a restart leaves of the keeper's series. Real
 * manager, real keeper, mock PTY; each side is held on a promise.
 *
 * Measured reach, by test name:
 * - `restoreWorker` no longer waits for a restart: none fails, because an
 *   overtaken activation still gives way.
 * - that, and a revived activation is never overtaken: "restart first" and
 *   "keeper first, not spawned".
 * - only the latter: "keeper first, not spawned".
 * - a restart does not kill the old terminal: "keeper first, spawned".
 * - the keeper sends its notice for a running worker: "a waiting series ends".
 */
import { describe, it, expect, spyOn } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  internalAgent,
  ptyOf,
  spawnedPtys,
  until,
  settle,
  beforeClose,
} from './conversion-hold-harness.js';
import { ManagedSessionKeeper } from '../bootstrap/managed-session-keeper.js';

/** Awaited before the database closes, also when an assertion failed before the test awaited it. */
function tracked<T>(work: Promise<T>): Promise<T> {
  beforeClose.push(() => work);
  return work;
}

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

const workerManager = () => h.manager['workerManager'];
const lifecycleDeps = () => h.manager['workerLifecycleManager']['deps'];
const liveTerminals = () => spawnedPtys().filter((pty) => !pty.killed);

/** A managed session whose agent has ended, and the keeper that will start it again. */
async function endedManagedAgent(options: { delayMs?: number; exitCode?: number } = {}) {
  const session = await createSession({ createdBy: h.ownerId });
  const workerId = workerOfType(session, 'agent').id;
  const first = ptyOf(session.id, workerId);
  await first.simulateExit(options.exitCode ?? 1);
  // It ended by itself, so it is not a live terminal.
  first.killed = true;
  await until(() => internalAgent(session.id, workerId).pty === null);

  const restores: Array<boolean | undefined> = [];
  const notices: string[] = [];
  const relaunches: unknown[] = [];
  const keeper = new ManagedSessionKeeper(
    [{ key: 'watch', sessionId: session.id, onRestart: 'again' }],
    {
      sessions: {
        managedStartState: (s, w) => h.manager.managedStartState(s, w),
        restoreWorker: async (s, w) => {
          const result = await h.manager.restoreWorker(s, w);
          restores.push(result.success ? result.wasRestored : undefined);
          return result;
        },
        sessionExists: async () => true,
      },
      notices: {
        deliverRestartNotice: async (_s, _w, key) => {
          notices.push(key);
          return { ok: true } as never;
        },
      },
      logger: {
        info: (fields: unknown) => {
          if ((fields as { event?: string }).event === 'agent_worker_relaunched') relaunches.push(fields);
        },
        warn: () => {},
        debug: () => {},
      },
    },
    { delaysMs: [options.delayMs ?? 0] },
  );
  beforeClose.push(async () => {
    keeper.stop();
    await keeper.whenIdle();
  });
  const end = () =>
    keeper.handleExit({
      sessionId: session.id,
      workerId,
      exit: {
        typedInitialPrompt: false,
        exitCode: options.exitCode ?? 1,
        signal: null,
        exitedAt: Date.now(),
        uptimeMs: 1000,
        lastHumanInputAt: null,
      },
    });
  return { sessionId: session.id, workerId, keeper, end, restores, notices, relaunches };
}

const restart = (sessionId: string, workerId: string) =>
  h.manager.restartAgentWorker(sessionId, workerId, 'system');

describe("SessionManager: a restart during the keeper's start of the same worker", () => {
  installConversionHoldHarness();

  it('restart first: the keeper start waits for it and gives way', async () => {
    const t = await endedManagedAgent();
    const hold = gatedOnce();
    const manager = workerManager();
    const original = manager.activateAgentWorkerPty.bind(manager);
    spyOn(manager, 'activateAgentWorkerPty').mockImplementationOnce(async (worker, params) => {
      await hold.stop();
      return original(worker, params);
    });
    const restarted = tracked(restart(t.sessionId, t.workerId));
    await hold.reached;

    expect(h.manager.managedStartState(t.sessionId, t.workerId)).toBe('not-now');
    const restore = tracked(h.manager.restoreWorker(t.sessionId, t.workerId));
    hold.release();

    expect(await restarted).not.toBeNull();
    expect(await restore).toMatchObject({ success: true, wasRestored: false });
    expect(liveTerminals()).toHaveLength(1);
    expect(spawnedPtys()).toHaveLength(2);
  });

  it('keeper first, not spawned: the restart succeeds and the keeper start gives way', async () => {
    const t = await endedManagedAgent();
    const hold = gatedOnce();
    const original = lifecycleDeps().getRepositoryEnvVars;
    spyOn(lifecycleDeps(), 'getRepositoryEnvVars').mockImplementationOnce(async (id) => {
      await hold.stop();
      return original(id);
    });
    t.end();
    await hold.reached;

    expect(await restart(t.sessionId, t.workerId)).not.toBeNull();
    hold.release();
    await t.keeper.whenIdle();

    expect(t.restores).toEqual([false]);
    expect(t.relaunches).toEqual([]);
    expect(t.notices).toEqual([]);
    expect(liveTerminals()).toHaveLength(1);
    expect(spawnedPtys()).toHaveLength(2);
  });

  it('keeper first, spawned: its terminal is replaced, the conversation stays, and its notice is sent once', async () => {
    const t = await endedManagedAgent();
    const hold = gatedOnce();
    const manager = workerManager();
    const original = manager.appendRestoreBoundaryMarker.bind(manager);
    spyOn(manager, 'appendRestoreBoundaryMarker').mockImplementationOnce(async (...args) => {
      await hold.stop();
      return original(...args);
    });
    t.end();
    await hold.reached;
    const conversation = internalAgent(t.sessionId, t.workerId).sdkSessionId;
    const delivered = h.manager.getSession(t.sessionId)!.initialPromptDelivered;

    expect(await restart(t.sessionId, t.workerId)).not.toBeNull();
    hold.release();
    await t.keeper.whenIdle();
    await settle();

    expect(t.restores).toEqual([true]);
    expect(t.relaunches).toHaveLength(1);
    expect(t.notices).toEqual(['watch']);
    expect(liveTerminals()).toHaveLength(1);
    expect(spawnedPtys()).toHaveLength(3);
    // The restore marker is written after the restart and changes neither of these.
    expect(conversation).toBeTruthy();
    expect(internalAgent(t.sessionId, t.workerId).sdkSessionId).toBe(conversation);
    expect(h.manager.getSession(t.sessionId)!.initialPromptDelivered).toBe(delivered);
    const stored = await h.manager.getPersistedSession(t.sessionId);
    expect(stored?.initialPromptDelivered).toBe(delivered);
  });

  it('a waiting series ends without a count or a notice, as after any successful start', async () => {
    const t = await endedManagedAgent({ delayMs: 50 });
    t.end();

    expect(await restart(t.sessionId, t.workerId)).not.toBeNull();
    await until(() => t.keeper.getEntryState(t.sessionId)?.state === 'ok');
    await t.keeper.whenIdle();

    expect(t.restores).toEqual([]);
    expect(t.relaunches).toEqual([]);
    expect(t.notices).toEqual([]);
    expect(liveTerminals()).toHaveLength(1);
  });

  it('a given-up series stays given up', async () => {
    const t = await endedManagedAgent({ exitCode: 127 });
    t.end();
    expect(t.keeper.getEntryState(t.sessionId)).toEqual({ state: 'gave-up', reason: 'cannot-run' });

    expect(await restart(t.sessionId, t.workerId)).not.toBeNull();

    expect(t.keeper.getEntryState(t.sessionId)).toEqual({ state: 'gave-up', reason: 'cannot-run' });
    expect(t.notices).toEqual([]);
  });
});
