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
  ptyOf,
  createSession,
  workerOfType,
  spawnCount,
  sleep,
  until,
  beforeClose,
} from './conversion-hold-harness.js';
import { SessionPausingError } from '../../lib/errors.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { InternalTerminalWorker } from '../worker-types.js';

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
  return { reached: reached.promise, release: () => gate.resolve(), fail: (error: Error) => gate.reject(error) };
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

  /** A resume parked behind an attach of the worker it starts, and a restart held in its own activation. */
  async function resumeBehindAttachDuringRestart() {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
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
    const restartHold = holdNextSpawnCwdCheck();
    const restart = h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    await restartHold.reached;
    return { sessionId, workerId, resume, parked, restart, restartHold };
  }

  it('starts nothing for a resume that wakes while a restart of the worker is in flight', async () => {
    const { sessionId, workerId, resume, parked, restart, restartHold } = await resumeBehindAttachDuringRestart();
    const old = internalAgent(sessionId, workerId);
    const spawnsBefore = spawnCount();
    parked.release();

    expect(await resume).not.toBeNull();
    expect(spawnCount()).toBe(spawnsBefore);
    expect(old.pty).toBeNull();

    restartHold.release();
    await restart;
    await parked.attach;
    expect(internalAgent(sessionId, workerId).pty).not.toBeNull();
    expect(spawnCount()).toBe(spawnsBefore + 1);
  });

  it('leaves a resumed session an attach and a restart can still start, when that restart fails', async () => {
    const { sessionId, workerId, resume, parked, restart, restartHold } = await resumeBehindAttachDuringRestart();
    const failure = restart.then(
      () => null,
      (error: unknown) => error,
    );
    const old = internalAgent(sessionId, workerId);
    parked.release();
    await resume;
    restartHold.fail(new Error('restart failed'));
    expect(await failure).toMatchObject({ message: 'restart failed' });
    await parked.attach;

    // The attach that was waiting for the restart started the worker the session still holds.
    expect(internalAgent(sessionId, workerId)).toBe(old);
    expect(old.pty).not.toBeNull();
    expect(await h.manager.restartAgentWorker(sessionId, workerId, 'fresh')).not.toBeNull();
    expect(internalAgent(sessionId, workerId).pty).not.toBeNull();
  });

  it('hands a lazy activation the replacement of a restart that is still in flight when it wakes', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await stopTerminal(sessionId, workerId);
    const parked = await parkAttach(sessionId, workerId);
    const lazy = h.manager.getAvailableWorker(sessionId, workerId);
    await sleep(20);
    const restartHold = holdNextSpawnCwdCheck();
    const restart = h.manager.restartAgentWorker(sessionId, workerId, 'fresh');
    await restartHold.reached;
    const spawnsBefore = spawnCount();
    parked.release();
    await sleep(20);
    expect(spawnCount()).toBe(spawnsBefore);
    restartHold.release();
    await restart;

    expect(await lazy).toBe(internalAgent(sessionId, workerId));
    expect(spawnCount()).toBe(spawnsBefore + 1);
    await parked.attach;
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

describe('SessionManager: a resume that is rolled back while something else starts workers', () => {
  installConversionHoldHarness();

  const START_FAILED = { code: 'session_start_failed' };

  /** A paused session with an agent worker and then a terminal worker. */
  async function pausedWithTerminal() {
    const { sessionId, workerId } = await sessionWithAgent();
    const terminal = await h.manager.createWorker(sessionId, { type: 'terminal', name: 'shell' });
    await h.manager.pauseSession(sessionId);
    return { sessionId, workerId, terminalId: terminal!.id };
  }

  /** Make the next call of `target[name]` wait, then run `after`. */
  function holdNext<T extends object>(target: T, name: keyof T, after: (run: () => unknown) => unknown) {
    const original = (target[name] as (...args: unknown[]) => unknown).bind(target);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    const spy = spyOn(target as Record<string, (...args: unknown[]) => unknown>, name as string);
    spy.mockImplementationOnce(async (...args: unknown[]) => {
      reached.resolve();
      await gate.promise;
      return after(() => original(...args));
    });
    return { reached: reached.promise, release: () => gate.resolve() };
  }

  const fail = (message: string) => () => {
    throw new Error(message);
  };

  async function expectPaused(sessionId: string) {
    expect(h.manager.getSession(sessionId)).toBeUndefined();
    const row = await h.manager.getSessionRepository().findById(sessionId);
    expect(row?.pausedAt).toBeDefined();
    expect(row?.serverPid ?? null).toBeNull();
  }

  it('leaves no terminal that an attach started while the resume was failing', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
    const lookup = holdNext(h.manager, 'getRepositoryEnvVars' as keyof typeof h.manager, fail('lookup failed'));

    const resume = h.manager.resumeSession(sessionId).catch((error: unknown) => error);
    await lookup.reached;
    expect(await h.manager.restoreWorker(sessionId, workerId)).toMatchObject({ success: true, wasRestored: true });
    const worker = internalAgent(sessionId, workerId);
    const pty = ptyOf(sessionId, workerId);
    lookup.release();

    expect(await resume).toMatchObject(START_FAILED);
    expect(pty.killed).toBe(true);
    expect(worker.pty).toBeNull();
    await expectPaused(sessionId);
  });

  it('starts nothing for an attach that is still waiting when the resume is rolled back', async () => {
    const { sessionId, terminalId } = await pausedWithTerminal();
    // The resume starts the agent, then fails before it reaches the terminal worker.
    const marker = holdNext(workerManager(), 'appendRestoreBoundaryMarker', fail('marker failed'));
    const resume = h.manager.resumeSession(sessionId).catch((error: unknown) => error);
    await marker.reached;
    const hold = holdNextSpawnCwdCheck();
    const attach = h.manager.restoreWorker(sessionId, terminalId).catch((error: unknown) => error);
    await hold.reached;
    const terminal = h.manager.getWorker(sessionId, terminalId) as InternalTerminalWorker;
    const spawnsBefore = spawnCount();
    // The attach wakes while the rollback is still stopping the agent.
    const kill = holdNext(workerManager(), 'killWorker', (run) => run());
    marker.release();
    await kill.reached;
    hold.release();

    expect(await attach).toBeInstanceOf(SessionPausingError);
    kill.release();
    expect(await resume).toMatchObject(START_FAILED);
    expect(spawnCount()).toBe(spawnsBefore);
    expect(terminal.pty).toBeNull();
    await expectPaused(sessionId);
  });

  it('leaves no terminal that was added while saving the resumed state was failing', async () => {
    const { sessionId, workerId } = await sessionWithAgent();
    await h.manager.pauseSession(sessionId);
    const save = holdNext(h.manager.getSessionRepository(), 'save', fail('save failed'));

    const resume = h.manager.resumeSession(sessionId).catch((error: unknown) => error);
    await save.reached;
    const added = await h.manager.createWorker(sessionId, { type: 'terminal', name: 'shell' });
    const terminal = h.manager.getWorker(sessionId, added!.id) as InternalTerminalWorker;
    const pty = terminal.pty as MockPty;
    const agentPty = ptyOf(sessionId, workerId);
    save.release();

    expect(await resume).toMatchObject(START_FAILED);
    expect(agentPty.killed).toBe(true);
    expect(pty.killed).toBe(true);
    expect(terminal.pty).toBeNull();
    await expectPaused(sessionId);
  });
});
