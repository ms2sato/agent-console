/**
 * Topic-split test for `SessionManager`: what its callers of an agent activation
 * do when another one started the terminal first, and that a restart does not
 * wait for an activation of the worker object it replaces.
 */
import { describe, it, expect, mock, spyOn } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  internalAgent,
  createSession,
  workerOfType,
  spawnCount,
  sleep,
  until,
  beforeClose,
} from './conversion-hold-harness.js';

const workerManager = () => h.manager['workerManager'];

async function sessionWithAgent() {
  const session = await createSession({ createdBy: h.ownerId });
  return { sessionId: session.id, workerId: workerOfType(session, 'agent').id };
}

function observe() {
  const manager = workerManager();
  const markers = spyOn(manager, 'appendRestoreBoundaryMarker');
  const activated = mock((_sessionId: string, _workerId: string) => {});
  h.manager.setSessionLifecycleCallbacks({ onWorkerActivated: activated });
  return { markers, activated };
}

/** Park the next activation before its spawn. */
function holdNextSpawnCwdCheck() {
  const manager = workerManager();
  const original = manager['assertSpawnCwdFn'];
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeClose.push(async () => gate.resolve());
  let held = false;
  manager['assertSpawnCwdFn'] = async (...args) => {
    if (!held) {
      held = true;
      reached.resolve();
      await gate.promise;
    }
    return original(...args);
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function stopTerminal(sessionId: string, workerId: string) {
  await workerManager().killWorker(internalAgent(sessionId, workerId), sessionId);
}

describe('SessionManager: overlapping activations of one agent worker', () => {
  installConversionHoldHarness();

  it('marks and announces once when two attaches revive the worker together', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await stopTerminal(sessionId, workerId);
    const { markers, activated } = observe();
    const spawnsBefore = spawnCount();
    const hold = holdNextSpawnCwdCheck();

    const first = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    const second = h.manager.restoreWorker(sessionId, workerId);
    await sleep(50);
    hold.release();
    const results = await Promise.all([first, second]);

    expect(results.map((result) => result.success && result.wasRestored)).toEqual([true, false]);
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(markers).toHaveBeenCalledTimes(1);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it('marks once when an attach comes while a resume starts the worker', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
    const { markers, activated } = observe();
    const spawnsBefore = spawnCount();
    const hold = holdNextSpawnCwdCheck();

    const resume = h.manager.resumeSession(sessionId);
    await hold.reached;
    const attach = h.manager.restoreWorker(sessionId, workerId);
    await sleep(50);
    hold.release();
    const [, attached] = await Promise.all([resume, attach]);

    expect(attached).toMatchObject({ success: true, wasRestored: false });
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(markers).toHaveBeenCalledTimes(1);
    expect(activated).not.toHaveBeenCalled();
  });

  it('marks once when an attach starts the worker before the resume gets to it', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
    const { markers, activated } = observe();
    const spawnsBefore = spawnCount();
    const manager = workerManager();
    const original = manager.activateAgentWorkerPty.bind(manager);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(manager, 'activateAgentWorkerPty').mockImplementationOnce(async (worker, params) => {
      reached.resolve();
      await gate.promise;
      return original(worker, params);
    });

    const resume = h.manager.resumeSession(sessionId);
    await reached.promise;
    const attached = await h.manager.restoreWorker(sessionId, workerId);
    gate.resolve();
    await resume;

    expect(attached).toMatchObject({ success: true, wasRestored: true });
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(markers).toHaveBeenCalledTimes(1);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it('announces once when two lazy activations overlap', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await stopTerminal(sessionId, workerId);
    const updated = mock(() => {});
    h.manager.setSessionLifecycleCallbacks({ onSessionUpdated: updated });
    const spawnsBefore = spawnCount();
    const hold = holdNextSpawnCwdCheck();

    const first = h.manager.getAvailableWorker(sessionId, workerId);
    await hold.reached;
    const second = h.manager.getAvailableWorker(sessionId, workerId);
    await sleep(50);
    hold.release();
    const results = await Promise.all([first, second]);

    expect(results).toEqual([internalAgent(sessionId, workerId), internalAgent(sessionId, workerId)]);
    expect(spawnCount()).toBe(spawnsBefore + 1);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  /** An attach parked before its spawn, so that the next caller of the same worker object waits for it. */
  async function parkAttach(sessionId: string, workerId: string) {
    const hold = holdNextSpawnCwdCheck();
    const attach = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    return { attach, release: hold.release };
  }

  it('resumes when a restart replaces the worker it was waiting for', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
    const { markers } = observe();
    const manager = workerManager();
    const original = manager.activateAgentWorkerPty.bind(manager);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(manager, 'activateAgentWorkerPty').mockImplementationOnce(async (worker, params) => {
      reached.resolve();
      await gate.promise;
      return original(worker, params);
    });
    const resume = h.manager.resumeSession(sessionId);
    await reached.promise;
    const parked = await parkAttach(sessionId, workerId);
    gate.resolve();
    await sleep(20);
    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    const replacement = internalAgent(sessionId, workerId);
    const spawnsBefore = spawnCount();
    const killed = spyOn(manager, 'killWorker');
    parked.release();

    expect(await resume).not.toBeNull();
    await parked.attach;

    expect(internalAgent(sessionId, workerId)).toBe(replacement);
    expect(replacement.pty).not.toBeNull();
    expect(spawnCount()).toBe(spawnsBefore);
    expect(killed).not.toHaveBeenCalled();
    expect(markers).not.toHaveBeenCalled();
  });

  it('hands a lazy activation the replacement when a restart replaces the worker it was waiting for', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await stopTerminal(sessionId, workerId);
    const parked = await parkAttach(sessionId, workerId);
    const lazy = h.manager.getAvailableWorker(sessionId, workerId).catch((error: unknown) => error);
    await sleep(20);
    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    const replacement = internalAgent(sessionId, workerId);
    const spawnsBefore = spawnCount();
    parked.release();

    expect(await lazy).toBe(replacement);
    await parked.attach;
    expect(spawnCount()).toBe(spawnsBefore);
  });

  it('restarts while an attach of the old worker object hangs, and the waiting attaches get the new one', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await stopTerminal(sessionId, workerId);
    const old = internalAgent(sessionId, workerId);
    const spawnsBefore = spawnCount();
    const hold = holdNextSpawnCwdCheck();

    const hanging = h.manager.restoreWorker(sessionId, workerId);
    await hold.reached;
    const waiting = h.manager.restoreWorker(sessionId, workerId);
    await sleep(20);
    expect(await h.manager.restartAgentWorker(sessionId, workerId, 'fresh')).not.toBeNull();

    const replacement = internalAgent(sessionId, workerId);
    expect(replacement).not.toBe(old);
    expect(replacement.pty).not.toBeNull();
    expect(spawnCount()).toBe(spawnsBefore + 1);

    hold.release();
    const results = await Promise.all([hanging, waiting]);

    expect(results.map((result) => result.success && result.worker)).toEqual([replacement, replacement]);
    await until(() => !workerManager().hasAgentActivationInProgress(old));
    expect(old.pty).toBeNull();
    expect(spawnCount()).toBe(spawnsBefore + 1);
  });
});
