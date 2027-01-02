/** Shared by the tests of overlapping activations of one shell worker; runs on the conversion-hold harness. */
import { mock, spyOn } from 'bun:test';
import { h, beforeClose } from './conversion-hold-harness.js';

const workerManager = () => h.manager['workerManager'];

export function sessionWorkers(sessionId: string) {
  const session = h.manager['sessions'].get(sessionId);
  if (!session) throw new Error('no session');
  return session.workers;
}

export function shellOf(sessionId: string, workerId: string) {
  const worker = sessionWorkers(sessionId).get(workerId);
  if (!worker || worker.type !== 'terminal') throw new Error('no shell worker');
  return worker;
}

/** A shell worker of the session whose shell is not running. */
export async function addStoppedShell(sessionId: string): Promise<string> {
  const created = await h.manager.createWorker(sessionId, { type: 'terminal' });
  if (!created) throw new Error('no shell worker created');
  await workerManager().killWorker(shellOf(sessionId, created.id), sessionId);
  return created.id;
}

export function observe() {
  const markers = spyOn(workerManager(), 'appendRestoreBoundaryMarker');
  const activated = mock((_sessionId: string, _workerId: string) => {});
  h.manager.setSessionLifecycleCallbacks({ onWorkerActivated: activated });
  return { markers, activated };
}

/** Park the next cwd check, which is the last wait before a spawn. */
function holdNextCwdCheck(onReached?: () => void) {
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
      onReached?.();
      await gate.promise;
    }
    return original(...args);
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

/**
 * Hold the first shell activation. By default it is held inside, at its cwd check. With
 * `holdCall: 'second'` the first caller is held before it asks at all, so that a later caller can go
 * first. `secondCall` resolves once a second caller has asked.
 */
export function holdFirstShellStart({ holdCall }: { holdCall?: 'second' } = {}) {
  const manager = workerManager();
  const original = manager.activateTerminalWorkerPty.bind(manager);
  const secondCall = Promise.withResolvers<void>();
  const resumeReached = Promise.withResolvers<void>();
  const callerGate = Promise.withResolvers<void>();
  const heldCallMade = Promise.withResolvers<void>();
  beforeClose.push(async () => callerGate.resolve());
  // Armed only once the first shell call is made: a resume starts the agent worker, which checks a
  // cwd too, before the shell.
  let cwd: ReturnType<typeof holdNextCwdCheck> | undefined;
  const cwdReached = Promise.withResolvers<void>();
  let calls = 0;
  spyOn(manager, 'activateTerminalWorkerPty').mockImplementation(async (worker, params) => {
    const call = ++calls;
    if (call === 1 && holdCall === 'second') {
      resumeReached.resolve();
      await callerGate.promise;
    }
    if (call === 1 && holdCall !== 'second') {
      cwd = holdNextCwdCheck(cwdReached.resolve);
    }
    const activation = original(worker, params);
    if (call === 1) heldCallMade.resolve();
    if (call === 2) secondCall.resolve();
    return activation;
  });
  return {
    reached: holdCall === 'second' ? resumeReached.promise : cwdReached.promise,
    resumeReached: resumeReached.promise,
    secondCall: secondCall.promise,
    heldCallMade: heldCallMade.promise,
    holdNextCwdCheck,
    release: () => {
      cwd?.release();
      callerGate.resolve();
    },
  };
}
