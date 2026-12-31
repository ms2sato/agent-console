/**
 * Topic-split test for `SessionManager.sendMessage`: what a message to an embedded agent answers when the
 * start it triggered or joined gave way.
 */
import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  beforeClose,
  EMBEDDED_DEF,
} from './conversion-hold-harness.js';
import { toSpawnAsUserResult } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { SpawnAsUserFn } from '../privilege-elevation.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { EmbeddedAgentActivationError } from '../embedded-agent-worker-service.js';

const service = () => h.manager['embeddedAgentWorkerService'];

/** What was written to the stdin of any spawned subprocess. */
let written: string[];

const fakeSpawn: SpawnAsUserFn = () => {
  const exited = Promise.withResolvers<number>();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const stream = () => new ReadableStream<Uint8Array>({ start: (controller) => void streams.push(controller) });
  const stdout = stream();
  const stderr = stream();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    for (const controller of streams) controller.close();
    exited.resolve(0);
  };
  beforeClose.push(async () => end());
  const stdin = { write: (data: string) => written.push(data), end: () => 0, flush: () => 0 };
  return toSpawnAsUserResult({
    subprocess: { pid: 41_000, exited: exited.promise, stdin, stdout, stderr, kill: end },
    stdin,
  });
};

/** Make the next start wait while it asks whether the worker was ever activated. */
function holdStart() {
  const outputs = service()['deps'].workerOutputFileManager;
  const original = outputs.hasEverBeenActivated.bind(outputs);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeClose.push(async () => gate.resolve());
  spyOn(outputs, 'hasEverBeenActivated').mockImplementationOnce(async (...args) => {
    reached.resolve();
    await gate.promise;
    return original(...args);
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function embeddedWorker() {
  const session = await createSession({ createdBy: h.ownerId, embedded: true });
  return { sessionId: session.id, workerId: workerOfType(session, 'embedded-agent').id };
}

const deliveries = () => written.filter((line) => line.includes('"type":"user-message"') && line.includes('hello'));

describe('SessionManager.sendMessage: an embedded agent that is starting', () => {
  installConversionHoldHarness();

  beforeEach(() => {
    written = [];
    Reflect.set(service(), 'spawnAsUserFn', fakeSpawn);
    Reflect.set(service(), 'shutdownGraceMs', 5);
  });

  /** A message whose start is held while `interrupt` runs. */
  async function messageInterruptedBy(interrupt: (sessionId: string, workerId: string) => Promise<unknown>) {
    const { sessionId, workerId } = await embeddedWorker();
    const held = holdStart();
    const answer = h.manager.sendMessage(sessionId, null, workerId, 'hello').then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await held.reached;
    await interrupt(sessionId, workerId);
    held.release();
    return answer;
  }

  // Catches: a message to a worker deleted during its start reporting a failed activation, not "not found".
  it('answers "not found" when the worker was deleted during the start', async () => {
    expect(await messageInterruptedBy((s, w) => h.manager.deleteWorker(s, w))).toEqual({ value: null });
    expect(deliveries()).toEqual([]);
  });

  // Catches: the same message reporting a failed activation instead of asking to send it again.
  it.each([
    ['a stop was asked during the start', (s: string, w: string) => h.manager.deactivateEmbeddedAgentWorker(s, w)],
    ['a terminal agent replaced the worker', (s: string, w: string) => h.manager.restartAgentWorker(s, w, 'fresh', CLAUDE_CODE_AGENT_ID)],
  ])('asks for the message again when %s', async (_name, interrupt) => {
    expect(await messageInterruptedBy(interrupt)).toMatchObject({ error: { code: 'STOPPING' } });
    expect(deliveries()).toEqual([]);
  });

  // Catches: the message being composed and named from the worker that was there before the start was awaited.
  it('delivers by the rules and name of the agent that took over during the start', async () => {
    const other = { ...EMBEDDED_DEF, id: 'other-embedded-agent', name: 'Other Model', provider: { ...EMBEDDED_DEF.provider, supportsImages: true } };
    const definitions = h.manager['workerLifecycleManager']['deps'].embeddedAgentManager;
    const original = definitions.getEmbeddedAgent.bind(definitions);
    spyOn(definitions, 'getEmbeddedAgent').mockImplementation((id) => (id === other.id ? other : original(id)));
    const resolve = service()['deps'].getEmbeddedAgent;
    spyOn(service()['deps'], 'getEmbeddedAgent').mockImplementation((id) => (id === other.id ? other : resolve(id)));
    const { sessionId, workerId } = await embeddedWorker();
    const nameBefore = h.manager.getWorker(sessionId, workerId)!.name;
    const image = { path: '/uploads/picture.png', mimeType: 'image/png', filename: 'picture.png', size: 1 };
    const held = holdStart();
    const answer = h.manager.sendMessage(sessionId, null, workerId, 'hello', [image]);
    await held.reached;
    await h.manager.restartAgentWorkerAsEmbedded(sessionId, workerId, other.id);
    held.release();
    const message = await answer;

    const nameAfter = h.manager.getWorker(sessionId, workerId)!.name;
    expect(nameAfter).not.toBe(nameBefore);
    expect(message?.toWorkerName).toBe(nameAfter);
    expect(deliveries()).toHaveLength(1);
    // The first agent cannot see images, so only the second one's rules keep the path in the text.
    expect(JSON.parse(deliveries()[0]).text).toContain(image.path);
  });

  // Control: an activation that fails for its own reason still propagates.
  it('passes on the error of a start that fails', async () => {
    const { sessionId, workerId } = await embeddedWorker();
    spyOn(service()['deps'], 'getEmbeddedAgent').mockReturnValue(undefined);

    await expect(h.manager.sendMessage(sessionId, null, workerId, 'hello')).rejects.toBeInstanceOf(
      EmbeddedAgentActivationError,
    );
    expect(deliveries()).toEqual([]);
  });

  // Control: a start nothing interrupts delivers the message.
  it('delivers a message once through an ordinary start', async () => {
    const { sessionId, workerId } = await embeddedWorker();

    expect(await h.manager.sendMessage(sessionId, null, workerId, 'hello')).not.toBeNull();
    expect(deliveries()).toHaveLength(1);
  });
});
