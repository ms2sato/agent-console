/**
 * Topic-split test for `EmbeddedAgentWorkerService`: a start that is still running when its worker is
 * deleted or replaced gives way, and leaves no process and no valid token.
 */
import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import {
  h,
  conversionParams,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  beforeClose,
  EMBEDDED_DEF,
} from './conversion-hold-harness.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { ActivationSupersededError } from '../worker-manager.js';
import * as fs from 'node:fs';
import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';

const service = () => h.manager['embeddedAgentWorkerService'];
const OTHER_DEF = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model' };

const CLAUDE_DEF = {
  ...EMBEDDED_DEF,
  engine: 'claude-sdk' as const,
  provider: { model: 'claude-model' },
};

/** What was written to the stdin of any spawned subprocess. */
let written: string[];
/** The subprocesses the service spawned and has not killed. */
let alive: Set<number>;
let spawns: number;
let stdinEnds: number;
let tokens: string[];

function fakeSpawn(): SpawnAsUserFn {
  let pid = 40_000;
  return () => {
    const id = ++pid;
    spawns += 1;
    alive.add(id);
    const exited = Promise.withResolvers<number>();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const stream = () => new ReadableStream<Uint8Array>({ start: (controller) => void streams.push(controller) });
    const stdout = stream();
    const stderr = stream();
    const end = () => {
      if (!alive.delete(id)) return;
      for (const controller of streams) controller.close();
      exited.resolve(0);
    };
    beforeClose.push(async () => end());
    const stdin = { write: (data: string) => written.push(data), end: () => ++stdinEnds, flush: () => 0 };
    return toSpawnAsUserResult({
      subprocess: { pid: id, exited: exited.promise, stdin, stdout, stderr, kill: end },
      stdin,
    });
  };
}

/** Make the first call of `target[method]` wait until released (`after`: once it has run); `fail` makes it reject. */
function holdFirstCall(target: object, method: string, { fail = false, after = false } = {}) {
  const original = Reflect.get(target, method) as (...args: unknown[]) => unknown;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeClose.push(async () => gate.resolve());
  let calls = 0;
  Reflect.set(target, method, async (...args: unknown[]) => {
    if (++calls !== 1) return original.apply(target, args);
    const result = after ? await original.apply(target, args) : undefined;
    reached.resolve();
    await gate.promise;
    if (fail) throw new Error('held call failed');
    return after ? result : original.apply(target, args);
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** Make the first start wait while it asks whether the worker was ever activated. */
const holdFirstStart = () => holdFirstCall(service()['deps'].workerOutputFileManager, 'hasEverBeenActivated');

function useOtherDefinition() {
  const definitions = h.manager['workerLifecycleManager']['deps'].embeddedAgentManager;
  const original = definitions.getEmbeddedAgent.bind(definitions);
  spyOn(definitions, 'getEmbeddedAgent').mockImplementation((id: string) => (id === OTHER_DEF.id ? OTHER_DEF : original(id)));
  const resolve = service()['deps'].getEmbeddedAgent;
  spyOn(service()['deps'], 'getEmbeddedAgent').mockImplementation((id) => (id === OTHER_DEF.id ? OTHER_DEF : resolve(id)));
}

/** The output files of the worker that exist, empty ones included. */
const outputFiles = (sessionId: string, workerId: string) => {
  const session = h.manager['sessions'].get(sessionId)!;
  const dir = `${service()['deps'].getPathResolver(session).getOutputsDir()}/${sessionId}`;
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith(workerId)) : [];
};

const settled = (promise: Promise<unknown>) => promise.then(() => 'started', (err: unknown) => err);

const running = (sessionId: string, workerId: string) => {
  const worker = h.manager.getWorker(sessionId, workerId);
  return worker?.type === 'embedded-agent' && worker.subprocess !== null;
};

async function embeddedWorker() {
  const session = await createSession({ createdBy: h.ownerId, embedded: true });
  return { sessionId: session.id, workerId: workerOfType(session, 'embedded-agent').id };
}

const registry = () => service()['deps'].mcpTokenRegistry as McpTokenRegistry;
const validTokens = () => tokens.filter((token) => registry().verify(token) !== null);

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(condition()).toBe(true);
}

describe('EmbeddedAgentWorkerService: a start whose worker is removed', () => {
  installConversionHoldHarness();

  beforeEach(() => {
    alive = new Set();
    spawns = 0;
    stdinEnds = 0;
    tokens = [];
    written = [];
    Reflect.set(service(), 'spawnAsUserFn', fakeSpawn());
    Reflect.set(service(), 'shutdownGraceMs', 5);
    const mint = registry().mint.bind(registry());
    spyOn(registry(), 'mint').mockImplementation((identity) => {
      const token = mint(identity);
      tokens.push(token);
      return token;
    });
  });

  it('spawns nothing and keeps no token for a worker deleted while it starts', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const start = h.manager.activateEmbeddedAgentWorker(sessionId, workerId).catch((err: unknown) => err);
    await held.reached;
    expect(await h.manager.deleteWorker(sessionId, workerId)).toBe(true);
    held.release();
    await start;

    expect(spawns).toBe(0);
    expect(validTokens()).toEqual([]);
  });

  it('starts the successor of a restarted worker while the old start is still held', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    const held = holdFirstStart();
    const start = h.manager.activateEmbeddedAgentWorker(sessionId, workerId).catch((err: unknown) => err);
    await held.reached;
    const successorAsked = Promise.withResolvers<void>();
    const activate = service().activate.bind(service());
    spyOn(service(), 'activate').mockImplementationOnce((...args) => {
      const activation = activate(...args);
      successorAsked.resolve();
      return activation;
    });
    const restart = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    await successorAsked.promise;
    held.release();
    await start;
    await restart;

    const successor = h.manager.getWorker(sessionId, workerId);
    expect(successor?.type === 'embedded-agent' && successor.subprocess !== null).toBe(true);
    expect(alive.size).toBe(1);
    expect(validTokens()).toHaveLength(1);
  });

  type Hold = { name: string; activatedBefore?: boolean; hold: () => ReturnType<typeof holdFirstCall> };
  const outputs = () => service()['deps'].workerOutputFileManager;
  const HOLDS: Hold[] = [
    { name: 'memory directory', hold: () => holdFirstCall(service(), 'ensureMemoryDirFn') },
    { name: 'activation history', hold: holdFirstStart },
    { name: 'first output reset', hold: () => holdFirstCall(outputs(), 'resetWorkerOutput') },
    { name: 'history read', activatedBefore: true, hold: () => holdFirstCall(outputs(), 'readHistoryWithOffset') },
    { name: 'restore read', activatedBefore: true, hold: () => holdFirstCall(outputs(), 'readHistoryForRestore') },
    { name: 'spawn user', hold: () => holdFirstCall(service()['deps'], 'resolveSpawnUsername') },
    { name: 'sandbox settings', hold: () => holdFirstCall(service(), 'resolveSandboxConfigFn') },
  ];

  async function workerWithHistory(activatedBefore?: boolean) {
    const ids = await embeddedWorker();
    if (activatedBefore) {
      await h.manager.activateEmbeddedAgentWorker(ids.sessionId, ids.workerId);
      await h.manager.deactivateEmbeddedAgentWorker(ids.sessionId, ids.workerId);
      spawns = 0;
    }
    return ids;
  }

  // Catches: a start that writes or spawns after any of its waits without asking whether its worker was
  // deleted, or that leaves the output it wrote behind.
  it.each(HOLDS)('gives way when the worker is deleted while the start waits for the $name', async (hold) => {
    const { sessionId, workerId } = await workerWithHistory(hold.activatedBefore);
    const held = hold.hold();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await h.manager.deleteWorker(sessionId, workerId);
    held.release();

    expect(await start).toBeInstanceOf(ActivationSupersededError);
    expect(spawns).toBe(0);
    expect(validTokens()).toEqual([]);
    expect(outputFiles(sessionId, workerId)).toEqual([]);
  });

  // Catches: a start whose process was spawned and then stopped by the deletion going on to register it, which
  // writes the output of the deleted worker again.
  it('keeps no output for a worker deleted between the spawn and the init command', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    spyOn(service()['deps'], 'getEmbeddedAgent').mockImplementation(() => CLAUDE_DEF);
    const held = holdFirstCall(service()['deps'], 'resolveDisableClaudeAiConnectors');
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    expect(spawns).toBe(1);
    await h.manager.deleteWorker(sessionId, workerId);
    held.release();

    expect(await start).toBeInstanceOf(ActivationSupersededError);
    expect(alive.size).toBe(0);
    expect(written.filter((line) => line.includes('"init"'))).toEqual([]);
    expect(validTokens()).toEqual([]);
    expect(outputFiles(sessionId, workerId)).toEqual([]);
  });

  // Catches: a replaced worker's start that resets or marks the output its successor now owns, including
  // from the restore failure branch.
  it.each([false, true])('leaves the output of the successor alone (held history read fails: %s)', async (fail) => {
    const { sessionId, workerId } = await workerWithHistory(fail);
    useOtherDefinition();
    const held = fail ? holdFirstCall(outputs(), 'readHistoryWithOffset', { fail }) : holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    const reset = spyOn(outputs(), 'resetWorkerOutput');
    const marker = spyOn(outputs(), 'appendRestoreFailureMarker');
    held.release();

    // The caller of the old start ends up at the new worker.
    expect(await start).toBe('started');
    expect(reset).not.toHaveBeenCalled();
    expect(marker).not.toHaveBeenCalled();
    expect(alive.size).toBe(1);
    expect(validTokens()).toHaveLength(1);
    expect(running(sessionId, workerId)).toBe(true);
  });

  // Catches: a same-definition restart (same worker object) waiting for the pending start, or that stopped
  // start later revoking the new start's token or clearing the worker it runs on.
  it('restarts without waiting for a pending start, which leaves the new one alone', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id);
    held.release();

    expect(await start).toBe('started');
    expect(spawns).toBe(1);
    expect(validTokens()).toHaveLength(1);
    expect(running(sessionId, workerId)).toBe(true);
  });

  // Catches: a restart or a conversion to an embedded agent answering with an activation failure instead of
  // "not found".
  it.each([
    ['restart', false, () => EMBEDDED_DEF.id],
    ['conversion to another embedded agent', false, () => OTHER_DEF.id],
    ['conversion from a terminal agent', true, () => EMBEDDED_DEF.id],
  ] as const)('answers a %s of a worker deleted during its start with "not found"', async (_name, terminal, target) => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    if (terminal) await h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID);
    const held = holdFirstStart();
    const restart = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, target());
    await held.reached;
    await h.manager.deleteWorker(sessionId, workerId);
    held.release();

    expect(await restart).toBeNull();
  });

  // Catches: a start refused during a deletion removing the history of a worker the deletion then keeps,
  // or the worker staying unstartable.
  it('keeps the history and starts later when a start gave way to a deletion that then failed', async () => {
    const { sessionId, workerId } = await workerWithHistory(true);
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    const removal = holdFirstCall(h.manager['workerLifecycleManager'], 'removeWorkerAndPersist', { fail: true });
    const deletion = settled(h.manager.deleteWorker(sessionId, workerId));
    await removal.reached;
    held.release();
    expect(await start).toBeInstanceOf(ActivationSupersededError);
    removal.release();
    expect(await deletion).toBeInstanceOf(Error);

    expect(outputFiles(sessionId, workerId)).not.toEqual([]);
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);
    expect(running(sessionId, workerId)).toBe(true);
  });

  // Catches: a message for a worker deleted during the start it triggered reporting an activation failure.
  it('answers a message to a worker deleted during its start as for any missing worker', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const panel = h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'hello');
    await held.reached;
    const composer = h.manager.sendMessage(sessionId, null, workerId, 'hello');
    await h.manager.deleteWorker(sessionId, workerId);
    held.release();

    expect(await panel).toEqual({ ok: false, code: 'NOT_ACTIVATED', error: 'not activated' });
    expect(await composer).toBeNull();
  });

  // Catches: a message waiting on a start whose worker turned into a terminal agent reporting a failed
  // activation instead of asking to send again.
  it('asks for a message again when a terminal agent replaced the worker during its start', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const panel = h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'hello');
    await held.reached;
    const composer = settled(h.manager.sendMessage(sessionId, null, workerId, 'hello'));
    await h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID);
    held.release();

    expect(await panel).toMatchObject({ ok: false, code: 'STOPPING' });
    expect(await composer).toMatchObject({ code: 'STOPPING' });
    expect(spawns).toBe(0);
  });

  // Catches: a notice that woke the old worker being lost, or written to the successor more than once.
  it('delivers a notice that woke the replaced worker to the new one, once', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    const held = holdFirstStart();
    const delivery = h.manager.sendEmbeddedAgentSystemNotification(sessionId, workerId, conversionParams());
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    held.release();

    expect(await delivery).toMatchObject({ ok: true });
    expect(written.filter((line) => line.includes('CONVERSION-NOTICE'))).toHaveLength(1);
  });

  // Catches: a slash command resolved for the engine of the worker that was there before the start was awaited.
  it('resolves a slash command for the agent that took over during the start', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    // The first agent's engine takes `/compact` as text; the second one's is sent the console's command.
    spyOn(service()['deps'], 'getEmbeddedAgent').mockImplementation((id) => (id === OTHER_DEF.id ? OTHER_DEF : CLAUDE_DEF));
    const held = holdFirstStart();
    const panel = h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, '/compact');
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    held.release();

    expect(await panel).toMatchObject({ ok: true });
    expect(written.filter((line) => line.includes('"type":"compact"'))).toHaveLength(1);
    expect(written.filter((line) => line.includes('"type":"user-message"') && line.includes('/compact'))).toEqual([]);
  });

  // Catches: a replaced worker's start discarding, by id, the notices held for the successor.
  it('keeps the held notices when the old start gives way', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    await h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'hello');
    await h.manager.sendEmbeddedAgentSystemNotification(sessionId, workerId, conversionParams());
    await h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
    expect(service().getHeldNotificationCount(workerId)).toBe(1);
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    held.release();
    await start;

    expect(service().getHeldNotificationCount(workerId)).toBe(1);
  });

  // Catches: a deletion that failed leaving the worker unstartable, or the start it stopped coming back.
  it('gives way to a deletion that failed before the start resumed, and starts later', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    spyOn(h.manager['workerLifecycleManager'], 'removeWorkerAndPersist' as never).mockImplementationOnce((async () => {
      throw new Error('persist failed');
    }) as never);
    await expect(h.manager.deleteWorker(sessionId, workerId)).rejects.toThrow('persist failed');
    held.release();

    expect(await start).toBeInstanceOf(ActivationSupersededError);
    expect(spawns).toBe(0);
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);
    expect(running(sessionId, workerId)).toBe(true);
  });

  // Catches: dropping the deletion mark. A start asked after the deletion's stop has nothing to cancel.
  it('spawns nothing for a start asked while the deletion is removing the worker', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const removal = holdFirstCall(h.manager['workerLifecycleManager'], 'removeWorkerAndPersist');
    const deletion = h.manager.deleteWorker(sessionId, workerId);
    await removal.reached;

    expect(await settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId))).toBeInstanceOf(ActivationSupersededError);
    expect(spawns).toBe(0);
    expect(validTokens()).toEqual([]);
    removal.release();
    await deletion;
  });

  // Catches: a conversion that leaves the pending start of the old worker running, which spawns before the
  // new worker takes its place.
  it.each([
    ['another embedded agent', true, 1],
    ['a terminal agent', false, 0],
  ] as const)('stops the pending start of a worker converted to %s', async (_name, toEmbedded, successors) => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    const wipe = holdFirstCall(service()['deps'].workerOutputFileManager, 'deleteWorkerOutput');
    const conversion = toEmbedded
      ? h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id)
      : h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID);
    await wipe.reached;
    held.release();
    await start;
    expect(spawns).toBe(0);
    wipe.release();
    await conversion;

    expect(spawns).toBe(successors);
    expect(alive.size).toBe(successors);
  });

  // Catches: a pause that waits for the pending start, or one that fails and leaves that start to spawn.
  it.each([false, true])('does not wait for a pending start to pause (the pause fails: %s)', async (fails) => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    if (fails) {
      spyOn(h.manager['sessionRepository'], 'save').mockImplementationOnce(async () => {
        throw new Error('save failed');
      });
    }
    const paused = await settled(h.manager.pauseSession(sessionId, 'user'));
    held.release();

    expect(paused instanceof Error).toBe(fails);
    expect(await start).toBeInstanceOf(fails ? ActivationSupersededError : SessionPausingError);
    expect(spawns).toBe(0);
    expect(validTokens()).toEqual([]);
  });

  // Catches: a message or notice that joined a cancelled start being lost or delivered twice when the
  // conversion fails and the old worker stays.
  it('keeps a notice and lets a message be sent again when the conversion that stopped their start fails', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    const held = holdFirstStart();
    const panel = h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'PANEL-MESSAGE');
    await held.reached;
    const notice = h.manager.deliverWorkerNotification(sessionId, workerId, conversionParams());
    spyOn(h.manager['workerManager'], 'initializeEmbeddedAgentWorker').mockImplementationOnce(() => {
      throw new Error('conversion failed');
    });
    await expect(h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id)).rejects.toThrow('conversion failed');
    held.release();
    // The message is refused, not dropped: it follows the notice's retry, whose turn may already be running.
    const answer = await panel;
    expect(answer.ok).toBe(false);
    expect(['STOPPING', 'TURN_IN_PROGRESS']).toContain(answer.ok ? '' : answer.code);
    expect((await notice).ok).toBe(true);
    // Turns sent to a subprocess; a later `init` also carries the restored history, which is not a delivery.
    const delivered = (text: string) =>
      written.filter((line) => line.includes('"type":"user-message"') && line.includes(text)).length;
    await until(() => delivered('CONVERSION-NOTICE') > 0);
    expect(delivered('PANEL-MESSAGE')).toBe(0);

    await h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
    expect(await h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'PANEL-MESSAGE')).toMatchObject({ ok: true });
    await h.manager['notificationOutbox']!.kick(sessionId, workerId);

    expect(delivered('PANEL-MESSAGE')).toBe(1);
    expect(delivered('CONVERSION-NOTICE')).toBe(1);
  });

  // Catches: a start of the old worker, asked during its conversion and resuming after it, revoking the new
  // worker's token.
  it('leaves the token of the new worker when a start asked during the conversion gives way', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    const wipe = holdFirstCall(service()['deps'].workerOutputFileManager, 'deleteWorkerOutput');
    const conversion = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    await wipe.reached;
    const held = holdFirstStart();
    const late = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    wipe.release();
    await conversion;
    held.release();
    await late;

    expect(spawns).toBe(1);
    expect(validTokens()).toHaveLength(1);
  });

  // Catches: a start of the old worker, asked after the conversion stopped it, spawning before the new worker
  // is in the session.
  it.each([
    ['another embedded agent', true, 1],
    ['a terminal agent', false, 0],
  ] as const)('starts nothing for a start asked during the conversion to %s', async (_name, toEmbedded, successors) => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);
    spawns = 0;
    const wipe = holdFirstCall(service()['deps'].workerOutputFileManager, 'deleteWorkerOutput');
    const conversion = toEmbedded
      ? h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id)
      : h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID);
    await wipe.reached;
    expect(await settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId))).toBeInstanceOf(ActivationSupersededError);
    expect(spawns).toBe(0);
    wipe.release();
    await conversion;

    expect(spawns).toBe(successors);
    expect(alive.size).toBe(successors);
    expect(validTokens()).toHaveLength(successors);
  });

  // Catches: a start asked once the old process has exited, while the conversion's stop has not returned.
  it('starts nothing for a start asked while the conversion is still stopping the old process', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);
    spawns = 0;
    const flush = holdFirstCall(service()['deps'].workerOutputFileManager, 'forceFlush');
    const conversion = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    await flush.reached;
    expect(running(sessionId, workerId)).toBe(false);
    expect(await settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId))).toBeInstanceOf(ActivationSupersededError);
    flush.release();
    await conversion;

    expect(spawns).toBe(1);
    expect(alive.size).toBe(1);
    expect(validTokens()).toHaveLength(1);
  });

  // Catches: a conversion that fails leaving the old worker marked as being replaced.
  it.each([
    ['another embedded agent', 'initializeEmbeddedAgentWorker'],
    ['a terminal agent', 'initializeAgentWorker'],
  ] as const)('can start the old worker after a failed conversion to %s', async (_name, step) => {
    const { sessionId, workerId } = await embeddedWorker();
    useOtherDefinition();
    spyOn(h.manager['workerManager'], step).mockImplementationOnce(() => {
      throw new Error('conversion failed');
    });
    const conversion =
      step === 'initializeAgentWorker'
        ? h.manager.restartAgentWorker(sessionId, workerId, 'fresh', CLAUDE_CODE_AGENT_ID)
        : h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, OTHER_DEF.id);
    await expect(conversion).rejects.toThrow('conversion failed');
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);

    expect(running(sessionId, workerId)).toBe(true);
  });

  // Catches: a cancelled start that resumes after an output write of its own and moves the worker's output
  // coordinates back under the start that replaced it.
  it.each([
    ['first output reset', false, 'resetWorkerOutput', []],
    ['restore read', true, 'readHistoryForRestore', []],
    ['restore failure marker', true, 'appendRestoreFailureMarker', ['readHistoryWithOffset']],
    ['restore failure reset', true, 'resetWorkerOutput', ['readHistoryWithOffset', 'appendRestoreFailureMarker']],
  ] as const)('leaves the output position to the new start when held after the %s', async (_name, before, step, failing) => {
    const { sessionId, workerId } = await workerWithHistory(before);
    for (const method of failing) {
      spyOn(outputs(), method).mockImplementationOnce(async () => {
        throw new Error('restore failed');
      });
    }
    const held = holdFirstCall(outputs(), step, { after: true });
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id);
    await h.manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'x'.repeat(500));
    const position = () => {
      const worker = h.manager.getWorker(sessionId, workerId);
      return worker?.type === 'embedded-agent' ? [worker.epoch, worker.outputOffset] : [];
    };
    const current = position();
    held.release();
    await start;

    expect(position()).toEqual(current);
  });

  /** A start held between its spawn and its `init` command. */
  async function heldBeforeInit(
    begin = (sessionId: string, workerId: string): Promise<unknown> =>
      h.manager.activateEmbeddedAgentWorker(sessionId, workerId),
  ) {
    const ids = await embeddedWorker();
    spyOn(service()['deps'], 'getEmbeddedAgent').mockImplementation(() => CLAUDE_DEF);
    const held = holdFirstCall(service()['deps'], 'resolveDisableClaudeAiConnectors');
    const activations: Promise<void>[] = [];
    const activate = service().activate.bind(service());
    spyOn(service(), 'activate').mockImplementation((...args) => {
      const activation = activate(...args);
      activations.push(activation);
      return activation;
    });
    const start = settled(begin(ids.sessionId, ids.workerId));
    await held.reached;
    expect(spawns).toBe(1);
    return { ...ids, held, start, activations };
  }

  const inits = () => written.filter((line) => line.includes('"type":"init"'));

  // Reach, measured by removing one line of the service at a time: fails without the `unsentToken` record at the
  // spawn, without the stop giving way a spawned start, without the release in the stop, and without the check
  // that the fields still hold the stopped process.
  it('starts again for a restart of a start that has spawned and not sent init', async () => {
    const { sessionId, workerId, held, start, activations } = await heldBeforeInit();
    const restart = h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, EMBEDDED_DEF.id);
    await until(() => activations.length === 2);
    expect(activations[1]).not.toBe(activations[0]);
    await restart;
    held.release();

    expect(await start).toBe('started');
    expect(running(sessionId, workerId)).toBe(true);
    expect(alive.size).toBe(1);
    expect(validTokens()).toHaveLength(1);
    expect(inits()).toHaveLength(1);
  });

  // Reach: fails without the `unsentToken` record, without the stop giving way a spawned start, without the
  // token revoke in the stop, without the release in the stop, and without the stdin end in the release.
  it('refuses the message and attach callers of a start stopped before init', async () => {
    // The message begins the start: one sent after the spawn does not join it.
    let message!: ReturnType<typeof h.manager.sendEmbeddedAgentUserMessage>;
    const { sessionId, workerId, held } = await heldBeforeInit(
      (session, worker) => (message = h.manager.sendEmbeddedAgentUserMessage(session, worker, 'hello')),
    );
    const attach = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);

    expect(running(sessionId, workerId)).toBe(false);
    expect(alive.size).toBe(0);
    expect(validTokens()).toEqual([]);
    // Ended by the stop: the start is still held, and may stay so.
    expect(stdinEnds).toBeGreaterThan(0);
    held.release();
    expect(await attach).toBeInstanceOf(ActivationSupersededError);
    expect(await message).toMatchObject({ ok: false, code: 'STOPPING' });
    expect(inits()).toEqual([]);
  });

  // Reach: fails without the `unsentToken` record, without the stop giving way a spawned start, and without
  // the kill or the release in the start's cancelled branch.
  it('reports no success for a start that resumes while its process is being stopped', async () => {
    const { sessionId, workerId, held, start } = await heldBeforeInit();
    const stop = h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
    held.release();

    expect(await start).toBeInstanceOf(ActivationSupersededError);
    // Killed by the start itself, not later by the stop's escalation.
    expect(alive.size).toBe(0);
    await stop;
    expect(validTokens()).toEqual([]);
    expect(inits()).toEqual([]);
  });

  // Reach: fails without the `unsentToken` record, without the stop giving way a spawned start, without the
  // check that the fields still hold the stopped process, and without the release in the start's cancelled branch.
  it('leaves a later start alone when the stop returns after it', async () => {
    const { sessionId, workerId, held, start } = await heldBeforeInit();
    const wait = holdFirstCall(service(), 'raceExit', { after: true });
    const stop = h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
    await wait.reached;
    held.release();
    await start;
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);
    wait.release();
    await stop;

    expect(running(sessionId, workerId)).toBe(true);
    expect(alive.size).toBe(1);
    expect(validTokens()).toHaveLength(1);
  });

  // Reach: fails without the `unsentToken` record and without the token revoke in the stop.
  it('stays paused, without waiting, for a pause before init', async () => {
    const { sessionId, held, start } = await heldBeforeInit();
    await h.manager.pauseSession(sessionId, 'user');

    expect(alive.size).toBe(0);
    expect(validTokens()).toEqual([]);
    held.release();
    expect(await start).toBeInstanceOf(SessionPausingError);
    expect(h.manager.getSession(sessionId)).toBeUndefined();
    expect(spawns).toBe(1);
    expect(inits()).toEqual([]);
  });

  // Reach: fails without the `unsentToken` record and without the token revoke in the stop.
  it('keeps no process, token or output for a deletion before init', async () => {
    const { sessionId, workerId, held, start } = await heldBeforeInit();
    await h.manager.deleteWorker(sessionId, workerId);

    expect(alive.size).toBe(0);
    expect(validTokens()).toEqual([]);
    held.release();
    expect(await start).toBeInstanceOf(ActivationSupersededError);
    expect(inits()).toEqual([]);
    expect(outputFiles(sessionId, workerId)).toEqual([]);
  });

  // Holds with and without the cancel of a spawned start. Reach: fails without the clearing of `unsentToken`
  // after `init`.
  it('does not cancel a start that has sent init, which still reports its failed save', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    const save = holdFirstCall(service()['deps'], 'persistSession', { fail: true });
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await save.reached;
    await h.manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
    save.release();

    expect(await start).toMatchObject({ message: 'held call failed' });
  });

  // Control: passes with and without the deletion checks.
  it('starts an ordinary worker', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    await h.manager.activateEmbeddedAgentWorker(sessionId, workerId);

    expect(running(sessionId, workerId)).toBe(true);
    expect(validTokens()).toHaveLength(1);
  });

  // Control: the session's own refusals keep their errors. Passes with and without the worker checks.
  it.each([
    ['pause', (id: string) => h.manager.pauseSession(id, 'user'), SessionPausingError],
    ['deletion', (id: string) => h.manager.deleteSession(id), SessionDeletingError],
  ] as const)('keeps the session %s answer for a held start', async (_name, end, expected) => {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdFirstStart();
    const start = settled(h.manager.activateEmbeddedAgentWorker(sessionId, workerId));
    await held.reached;
    await end(sessionId);
    held.release();

    expect(await start).toBeInstanceOf(expected);
    expect(spawns).toBe(0);
    expect(validTokens()).toEqual([]);
  });
});
