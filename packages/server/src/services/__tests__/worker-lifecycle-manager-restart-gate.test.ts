/**
 * Topic-split test for `WorkerLifecycleManager`: at most one restart of a given
 * worker is in progress at a time. Each test stops the first restart on a
 * promise it controls and acts while it is in flight.
 *
 * With the production files as they were before the gate, every test here
 * failed:
 * - refuses a second terminal restart, which spawns, kills and renames nothing
 * - refuses "a switch to embedded" while "a terminal restart" is in flight
 * - refuses "a terminal restart" while "a switch to embedded" is in flight
 * - refuses "a same-definition embedded restart" while "a same-definition embedded restart" is in flight
 * - refuses "a switch to terminal" while "a same-definition embedded restart" is in flight
 * - refuses "a same-definition embedded restart" while "a switch to terminal" is in flight
 * - refuses "a same-definition embedded restart" while "a definition switch" is in flight
 * - spawns one terminal for two requests, the first held before its activation
 * - spawns one terminal for two requests, the first held after its activation
 * - accepts a restart again after the first one succeeded
 * - accepts a restart again after the first one threw, and keeps no entry
 * - accepts a restart again after the first one returned null
 * - restarts two workers of one session at the same time
 * - keeps no entry after the session is deleted mid-restart
 * - spawns nothing between the kill and the new worker, and answers with the restart's worker
 * - spawns nothing when the restart begins while the attach is already activating
 * - spawns nothing when a restart begins and ends while the attach is activating
 * - answers from the old worker after the restart it waited for failed
 * - logs a refusal with the age of the running restart, as a warning past a minute
 * - leaves the worker deletable while its restart is refused
 *
 * One test passed in both, by nature: "answers as before when no restart is in flight".
 */
import { describe, it, expect, spyOn } from 'bun:test';
import {
  h,
  EMBEDDED_DEF,
  installConversionHoldHarness,
  internalAgent,
  ready,
  settle,
  spawnCount,
  createSession,
  workerOfType,
  beforeClose,
} from './conversion-hold-harness.js';
import { mockGit } from '../../__tests__/utils/mock-git-helper.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { rootLogger } from '../../lib/logger.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import type { WorkerLifecycleManager, WorkerLifecycleDeps } from '../worker-lifecycle-manager.js';
import type { WorkerManager } from '../worker-manager.js';

const OTHER_EMBEDDED_DEF = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model' };

const REFUSAL = {
  statusCode: 409,
  code: 'worker_restart_in_progress',
  message: 'This agent is already restarting. Try again in a moment.',
};

const lifecycle = () =>
  (h.manager as unknown as { workerLifecycleManager: WorkerLifecycleManager }).workerLifecycleManager;
const lifecycleDeps = () => (lifecycle() as unknown as { deps: WorkerLifecycleDeps }).deps;
const workerManager = () => (h.manager as unknown as { workerManager: WorkerManager }).workerManager;
/** -1 where there is no in-flight set at all, so that "empty" cannot pass for want of it. */
const inFlight = () => (lifecycle() as unknown as { restartsInFlight?: Map<string, { startedAt: number }> }).restartsInFlight?.size ?? -1;

/** No embedded loop is spawned, and a second definition exists. */
function stubEmbedded() {
  const deps = lifecycleDeps();
  const activate = spyOn(deps, 'activateEmbeddedAgentWorker').mockResolvedValue(undefined);
  const deactivate = spyOn(deps, 'deactivateEmbeddedAgentWorker').mockResolvedValue(undefined);
  spyOn(deps.embeddedAgentManager, 'getEmbeddedAgent').mockImplementation((id) =>
    [EMBEDDED_DEF, OTHER_EMBEDDED_DEF].find((def) => def.id === id),
  );
  return { activate, deactivate };
}

/** Stop the first `count` terminal activations before or after they spawn. */
function holdActivation(when: 'before' | 'after' = 'before', count = 1) {
  const manager = workerManager();
  const original = manager.activateAgentWorkerPty.bind(manager);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const spawned: MockPty[] = [];
  let calls = 0;
  const spy = spyOn(manager, 'activateAgentWorkerPty').mockImplementation(async (worker, params) => {
    const held = ++calls <= count;
    if (held && when === 'before') {
      if (calls === count) reached.resolve();
      await gate.promise;
    }
    await original(worker, params);
    spawned.push(worker.pty as MockPty);
    if (held && when === 'after') {
      if (calls === count) reached.resolve();
      await gate.promise;
    }
  });
  beforeClose.push(async () => gate.resolve());
  return { spy, spawned, reached: reached.promise, release: () => gate.resolve(), fail: (e: Error) => gate.reject(e) };
}

/** Stop the first embedded activation. */
function holdEmbeddedActivation(activate: ReturnType<typeof stubEmbedded>['activate']) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  activate.mockImplementationOnce(async () => {
    reached.resolve();
    await gate.promise;
  });
  beforeClose.push(async () => gate.resolve());
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function sessionWithWorker(options: { embedded?: boolean } = {}) {
  const session = await createSession({ createdBy: h.ownerId, embedded: options.embedded });
  const workerId = workerOfType(session, options.embedded ? 'embedded-agent' : 'agent').id;
  return { sessionId: session.id, workerId };
}

type Target = { sessionId: string; workerId: string };
type Body = keyof typeof BODIES;

const BODIES = {
  'a terminal restart': ({ sessionId, workerId }: Target) =>
    h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID),
  'a switch to terminal': ({ sessionId, workerId }: Target) =>
    h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID),
  'a switch to embedded': ({ sessionId, workerId }: Target) =>
    h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id),
  'a same-definition embedded restart': ({ sessionId, workerId }: Target) =>
    h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id),
  'a definition switch': ({ sessionId, workerId }: Target) =>
    h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_EMBEDDED_DEF.id),
};

/** Which activation the first body reaches, and so where it can be stopped. */
const HOLDS_PTY: ReadonlySet<Body> = new Set<Body>(['a terminal restart', 'a switch to terminal']);

const PAIRS: Array<{ embedded: boolean; first: Body; second: Body }> = [
  { embedded: false, first: 'a terminal restart', second: 'a switch to embedded' },
  { embedded: false, first: 'a switch to embedded', second: 'a terminal restart' },
  { embedded: true, first: 'a same-definition embedded restart', second: 'a same-definition embedded restart' },
  { embedded: true, first: 'a same-definition embedded restart', second: 'a switch to terminal' },
  { embedded: true, first: 'a switch to terminal', second: 'a same-definition embedded restart' },
  { embedded: true, first: 'a definition switch', second: 'a same-definition embedded restart' },
];

describe('WorkerLifecycleManager: one restart of a worker at a time', () => {
  installConversionHoldHarness();

  it('refuses a second terminal restart, which spawns, kills and renames nothing', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = h.manager.restartAgentWorker(target.sessionId, target.workerId, 'fresh');
    await hold.reached;
    const kill = spyOn(workerManager(), 'killWorker');
    mockGit.renameBranch.mockClear();

    await expect(
      h.manager.restartAgentWorker(target.sessionId, target.workerId, 'fresh', undefined, 'another-branch'),
    ).rejects.toMatchObject(REFUSAL);

    expect(hold.spy).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(mockGit.renameBranch).not.toHaveBeenCalled();
    hold.release();
    expect(await first).not.toBeNull();
  });

  for (const { embedded, first, second } of PAIRS) {
    it(`refuses "${second}" while "${first}" is in flight`, async () => {
      const target = await sessionWithWorker({ embedded });
      const stubs = stubEmbedded();
      const pty = HOLDS_PTY.has(first) ? holdActivation() : null;
      const hold = pty ?? holdEmbeddedActivation(stubs.activate);
      const running = BODIES[first](target);
      await hold.reached;
      const kill = spyOn(workerManager(), 'killWorker');
      const before = {
        embeddedActivations: stubs.activate.mock.calls.length,
        deactivations: stubs.deactivate.mock.calls.length,
        ptyActivations: pty?.spy.mock.calls.length ?? 0,
      };

      await expect(BODIES[second](target)).rejects.toMatchObject(REFUSAL);

      expect({
        embeddedActivations: stubs.activate.mock.calls.length,
        deactivations: stubs.deactivate.mock.calls.length,
        ptyActivations: pty?.spy.mock.calls.length ?? 0,
      }).toEqual(before);
      expect(kill).not.toHaveBeenCalled();
      hold.release();
      expect(await running).not.toBeNull();
    });
  }

  for (const when of ['before', 'after'] as const) {
    it(`spawns one terminal for two requests, the first held ${when} its activation`, async () => {
      const target = await sessionWithWorker();
      const hold = holdActivation(when);
      const first = h.manager.restartAgentWorker(target.sessionId, target.workerId, 'fresh');
      await hold.reached;

      await expect(
        h.manager.restartAgentWorker(target.sessionId, target.workerId, 'fresh'),
      ).rejects.toMatchObject(REFUSAL);
      hold.release();
      await first;

      expect(hold.spawned).toHaveLength(1);
      const holding = internalAgent(target.sessionId, target.workerId).pty;
      expect(hold.spawned.filter((pty) => !pty.killed && pty !== holding)).toEqual([]);
    });
  }

  it('accepts a restart again after the first one succeeded', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    await hold.reached;
    await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);
    expect(inFlight()).toBe(1);
    hold.release();
    await first;

    expect(inFlight()).toBe(0);
    expect(await BODIES['a terminal restart'](target)).not.toBeNull();
  });

  it('accepts a restart again after the first one threw, and keeps no entry', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    await hold.reached;
    await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);
    hold.fail(new Error('spawn failed'));
    await expect(first).rejects.toThrow('spawn failed');

    expect(inFlight()).toBe(0);
    expect(await BODIES['a terminal restart'](target)).not.toBeNull();
  });

  it('accepts a restart again after the first one returned null', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    await hold.reached;
    await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);
    // The restart's own look for the session, after its activation, finds none.
    spyOn(lifecycleDeps(), 'getSession').mockReturnValueOnce(undefined);
    hold.release();

    expect(await first).toBeNull();
    expect(inFlight()).toBe(0);
    expect(await BODIES['a terminal restart'](target)).not.toBeNull();
  });

  it('restarts two workers of one session at the same time', async () => {
    const target = await sessionWithWorker();
    const second = (await h.manager.createWorker(target.sessionId, {
      type: 'agent',
      agentId: CLAUDE_CODE_AGENT_ID,
      name: 'Second',
    }))!;
    const other = { sessionId: target.sessionId, workerId: second.id };
    const hold = holdActivation('before', 2);
    const restarts = [BODIES['a terminal restart'](target), BODIES['a terminal restart'](other)];
    await hold.reached;

    expect(inFlight()).toBe(2);
    await expect(BODIES['a terminal restart'](other)).rejects.toMatchObject(REFUSAL);
    hold.release();

    expect((await Promise.all(restarts)).map((worker) => worker?.id)).toEqual([target.workerId, second.id]);
    expect(inFlight()).toBe(0);
  });

  it('keeps no entry after the session is deleted mid-restart', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    first.catch(() => {});
    await hold.reached;
    expect(inFlight()).toBe(1);

    expect(await h.manager.deleteSession(target.sessionId)).toBe(true);
    hold.release();
    await Promise.allSettled([first]);

    expect(inFlight()).toBe(0);
  });
});

/** Stop the restart's terminal activation, letting an attach's own go on. */
function holdRestartActivation() {
  const manager = workerManager();
  const original = manager.activateAgentWorkerPty.bind(manager);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  spyOn(manager, 'activateAgentWorkerPty').mockImplementation(async (worker, params) => {
    if (!params.revived) {
      reached.resolve();
      await gate.promise;
    }
    await original(worker, params);
  });
  beforeClose.push(async () => gate.resolve());
  return { reached: reached.promise, release: () => gate.resolve(), fail: (e: Error) => gate.reject(e) };
}

/** Stop the first terminal activation from now on at its last await before the spawn. */
function holdBeforeSpawn() {
  const manager = workerManager() as unknown as { assertSpawnCwdFn: (...args: unknown[]) => Promise<void> };
  const original = manager.assertSpawnCwdFn;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  manager.assertSpawnCwdFn = async (...args) => {
    if (!held) {
      held = true;
      reached.resolve();
      await gate.promise;
    }
    await original(...args);
  };
  beforeClose.push(async () => gate.resolve());
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** A worker whose terminal is gone, so that an attach has to start one. */
async function workerWithoutTerminal() {
  const target = await sessionWithWorker();
  await workerManager().killWorker(internalAgent(target.sessionId, target.workerId), target.sessionId);
  expect(internalAgent(target.sessionId, target.workerId).pty).toBeNull();
  return target;
}

/** Whether `promise` has settled by the time everything already queued ran. */
function watchSettled(promise: Promise<unknown>) {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });
  return () => settled;
}

describe('WorkerLifecycleManager: an attach during a restart', () => {
  installConversionHoldHarness();

  it('spawns nothing between the kill and the new worker, and answers with the restart\'s worker', async () => {
    const target = await sessionWithWorker();
    const restarting = holdRestartActivation();
    const spawnsBefore = spawnCount();
    const restart = BODIES['a terminal restart'](target);
    await restarting.reached;

    const attach = h.manager.restoreWorker(target.sessionId, target.workerId);
    const attached = watchSettled(attach);
    await settle();
    expect(spawnCount()).toBe(spawnsBefore);
    expect(attached()).toBe(false);
    restarting.release();
    await restart;

    const result = await attach;
    expect(result).toMatchObject({ success: true, wasRestored: false });
    expect(result.success && result.worker).toBe(internalAgent(target.sessionId, target.workerId));
    expect(spawnCount()).toBe(spawnsBefore + 1);
  });

  it('spawns nothing when the restart begins while the attach is already activating', async () => {
    const target = await workerWithoutTerminal();
    const attaching = holdBeforeSpawn();
    const restarting = holdRestartActivation();
    const spawnsBefore = spawnCount();
    const attach = h.manager.restoreWorker(target.sessionId, target.workerId);
    const attached = watchSettled(attach);
    await attaching.reached;
    const restart = BODIES['a terminal restart'](target);
    await restarting.reached;
    const error = spyOn(rootLogger, 'error');
    try {
      attaching.release();
      await settle();
      expect(spawnCount()).toBe(spawnsBefore);
      expect(attached()).toBe(false);
      restarting.release();
      await restart;

      const result = await attach;
      expect(result.success && result.worker).toBe(internalAgent(target.sessionId, target.workerId));
      expect(spawnCount()).toBe(spawnsBefore + 1);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('spawns nothing when a restart begins and ends while the attach is activating', async () => {
    const target = await workerWithoutTerminal();
    const attaching = holdBeforeSpawn();
    const spawnsBefore = spawnCount();
    const attach = h.manager.restoreWorker(target.sessionId, target.workerId);
    await attaching.reached;
    await BODIES['a terminal restart'](target);

    attaching.release();

    const result = await attach;
    expect(result).toMatchObject({ success: true, wasRestored: false });
    expect(result.success && result.worker).toBe(internalAgent(target.sessionId, target.workerId));
    expect(spawnCount()).toBe(spawnsBefore + 1);
  });

  it('answers from the old worker after the restart it waited for failed', async () => {
    const target = await sessionWithWorker();
    const old = internalAgent(target.sessionId, target.workerId);
    const restarting = holdRestartActivation();
    const spawnsBefore = spawnCount();
    const restart = BODIES['a terminal restart'](target);
    restart.catch(() => {});
    await restarting.reached;
    const attach = h.manager.restoreWorker(target.sessionId, target.workerId);
    const attached = watchSettled(attach);
    await settle();
    expect(attached()).toBe(false);

    restarting.fail(new Error('spawn failed'));
    await expect(restart).rejects.toThrow('spawn failed');

    const result = await attach;
    expect(result).toMatchObject({ success: true, wasRestored: true });
    expect(result.success && result.worker).toBe(old);
    expect(spawnCount()).toBe(spawnsBefore + 1);
  });

  it('answers as before when no restart is in flight', async () => {
    const target = await sessionWithWorker();
    ready(internalAgent(target.sessionId, target.workerId).pty as MockPty);
    expect(await h.manager.restoreWorker(target.sessionId, target.workerId)).toMatchObject({
      success: true,
      wasRestored: false,
    });
    await workerManager().killWorker(internalAgent(target.sessionId, target.workerId), target.sessionId);

    expect(await h.manager.restoreWorker(target.sessionId, target.workerId)).toMatchObject({
      success: true,
      wasRestored: true,
    });
  });
});

describe('WorkerLifecycleManager: a restart that does not end', () => {
  installConversionHoldHarness();

  it('logs a refusal with the age of the running restart, as a warning past a minute', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    await hold.reached;
    const info = spyOn(rootLogger, 'info');
    const warn = spyOn(rootLogger, 'warn');
    const refusals = (spy: typeof info) =>
      spy.mock.calls.filter((call) => String(call[1]).startsWith('Refused a restart')).map((call) => call[0] as unknown);
    try {
      await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);
      expect(refusals(info)).toEqual([{ ...target, ageSeconds: 0 }]);
      expect(refusals(warn)).toEqual([]);

      const [record] = [
        ...(lifecycle() as unknown as { restartsInFlight: Map<string, { startedAt: number }> }).restartsInFlight.values(),
      ];
      record!.startedAt -= 61_000;
      await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);
      expect(refusals(warn)).toEqual([{ ...target, ageSeconds: 61 }]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
    hold.release();
    await first;
  });

  it('leaves the worker deletable while its restart is refused', async () => {
    const target = await sessionWithWorker();
    const hold = holdActivation();
    const first = BODIES['a terminal restart'](target);
    first.catch(() => {});
    await hold.reached;
    await expect(BODIES['a terminal restart'](target)).rejects.toMatchObject(REFUSAL);

    expect(await h.manager.deleteWorker(target.sessionId, target.workerId)).toBe(true);
    expect(h.manager.getWorker(target.sessionId, target.workerId)).toBeUndefined();
    hold.release();
    await Promise.allSettled([first]);
  });
});

