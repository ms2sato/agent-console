/**
 * Topic-split test for `WorkerLifecycleManager`: its callers of a shell activation do nothing when
 * another one started the shell first. The second call is made, and only then the first released.
 */
import { describe, it, expect, mock } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  spawnCount,
} from './conversion-hold-harness.js';
import {
  addStoppedShell,
  holdFirstShellStart,
  observe,
  sessionWorkers,
  shellOf,
} from './overlapping-shell-fixtures.js';

async function sessionWithStoppedShell() {
  const session = await createSession({ createdBy: h.ownerId });
  return { sessionId: session.id, workerId: await addStoppedShell(session.id) };
}

describe('WorkerLifecycleManager: overlapping activations of one shell worker', () => {
  installConversionHoldHarness();

  // Catches: an attach that ignores `spawned: false` and marks or announces a second time.
  it('marks and announces once when two attaches revive the shell together', async () => {
    const { sessionId, workerId } = await sessionWithStoppedShell();
    const { markers, activated } = observe();
    const spawnsBefore = spawnCount();
    const hold = holdFirstShellStart();

    const first = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    const second = h.manager.restoreWorker(sessionId, workerId);
    await hold.secondCall;
    hold.release();
    const results = await Promise.all([first, second]);

    expect(results.map((result) => result.success && result.wasRestored)).toEqual([true, false]);
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(markers).toHaveBeenCalledTimes(1);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  // Catches: an attach that ignores `spawned: false` and broadcasts a second time.
  it('broadcasts the session once when two attaches revive the shell together', async () => {
    const { sessionId, workerId } = await sessionWithStoppedShell();
    const updated = mock(() => {});
    h.manager.setSessionLifecycleCallbacks({ onSessionUpdated: updated });
    const spawnsBefore = spawnCount();
    const hold = holdFirstShellStart();

    const first = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    const second = h.manager.restoreWorker(sessionId, workerId);
    await hold.secondCall;
    hold.release();
    const results = await Promise.all([first, second]);

    const shell = shellOf(sessionId, workerId);
    expect(results.map((result) => result.success && result.worker)).toEqual([shell, shell]);
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  // Catches: a shell attach that reports `ActivationSupersededError` as a failure instead of starting over.
  it('hands a waiting attach what runs under the id by then', async () => {
    const { sessionId, workerId } = await sessionWithStoppedShell();
    const hold = holdFirstShellStart();

    const first = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    const second = h.manager.restoreWorker(sessionId, workerId);
    await hold.secondCall;
    const old = shellOf(sessionId, workerId);
    const replacement = { ...old, pty: ptyOfAnotherShell(sessionId) };
    sessionWorkers(sessionId).set(workerId, replacement);
    const spawnsBefore = spawnCount();
    hold.release();

    const waited = await second;
    expect(waited).toMatchObject({ success: true, wasRestored: false });
    expect(waited.success && waited.worker).toBe(replacement);
    expect(await first).toMatchObject({ success: true, wasRestored: false });
    expect(spawnCount()).toBe(spawnsBefore);
  });
});

/** A live PTY to stand for the one a replacement runs. */
function ptyOfAnotherShell(sessionId: string) {
  for (const worker of sessionWorkers(sessionId).values()) {
    if ('pty' in worker && worker.pty) return worker.pty;
  }
  throw new Error('no running worker');
}
