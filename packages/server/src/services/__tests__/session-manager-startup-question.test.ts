/**
 * How SessionManager wires the start-up question TODO: the real detector arms it, and every way a worker's
 * terminal ends cancels it.
 */
import { describe, it, expect, jest, afterEach, spyOn, mock } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  ptyOf,
  openTodos,
  until,
} from './conversion-hold-harness.js';
import { STARTUP_QUESTION_TODO_DELAY_MS } from '../startup-question-todo.js';

const fixture = async (): Promise<string[]> => {
  const { chunks }: { chunks: string[] } = await Bun.file(
    `${import.meta.dir}/../agents/__tests__/fixtures/screen-trustfolder-no-120x30.json`,
  ).json();
  expect(chunks.length).toBeGreaterThan(0);
  return chunks;
};

const waits = () => h.manager['startupQuestionTodo']['waits'].size;

function agentWorker(sessionId: string, workerId: string) {
  const worker = h.manager.getWorker(sessionId, workerId);
  if (worker?.type !== 'agent') throw new Error('No agent worker');
  return worker;
}

/** A session whose agent terminal shows the start-up question, with its timer armed. */
async function atStartupQuestion() {
  const session = await createSession();
  const workerId = workerOfType(session, 'agent').id;
  const chunks = await fixture();
  const pty = ptyOf(session.id, workerId);
  for (const chunk of chunks) pty.simulateData(chunk);
  await until(() => waits() === 1);
  return { session, workerId, pty };
}

type Ended = Awaited<ReturnType<typeof atStartupQuestion>>;

describe('SessionManager: the start-up question TODO', () => {
  installConversionHoldHarness();
  afterEach(() => {
    jest.useRealTimers();
  });

  it('creates the TODO a minute after the real detector reads the question', async () => {
    const session = await createSession();
    const workerId = workerOfType(session, 'agent').id;
    const chunks = await fixture();

    jest.useFakeTimers();
    for (const chunk of chunks) ptyOf(session.id, workerId).simulateData(chunk);
    jest.advanceTimersByTime(300);
    // The screen is read on a timer of its own, after the writes to it.
    jest.advanceTimersByTime(1);
    jest.advanceTimersByTime(STARTUP_QUESTION_TODO_DELAY_MS);
    jest.useRealTimers();

    await until(async () => (await openTodos(session.id)).length === 1);
    expect((await openTodos(session.id))[0].id).toStartWith(`startup-question:${session.id}:${workerId}:`);
  });

  it.each([
    ['the terminal exits', async ({ pty }: Ended) => { await pty.simulateExit(1); }],
    ['the worker is deleted', async ({ session, workerId }: Ended) => { await h.manager.deleteWorker(session.id, workerId); }],
    ['the worker is restarted', async ({ session, workerId }: Ended) => { await h.manager.restartAgentWorker(session.id, workerId, 'fresh'); }],
    ['the session is paused', async ({ session }: Ended) => { await h.manager.pauseSession(session.id, 'user'); }],
    ['the session is deleted', async ({ session }: Ended) => { await h.manager.deleteSession(session.id); }],
    ['the session is force deleted', async ({ session }: Ended) => { await h.manager.forceDeleteSession(session.id); }],
    ['the manager is disposed', async () => { h.manager.dispose(); }],
  ])('leaves no timer and no screen model when %s', async (_name, end) => {
    const context = await atStartupQuestion();
    const detector = agentWorker(context.session.id, context.workerId).activityDetector!;
    expect(detector['screen']).not.toBeNull();

    await end(context);

    expect(waits()).toBe(0);
    expect(detector['screen']).toBeNull();
  });

  it.each([
    ['exits', async ({ pty }: Ended) => { await pty.simulateExit(1); }],
    ['is killed', async ({ session }: Ended) => { await h.manager.killSessionWorkers(session.id); }],
  ])('stops reading asking once the terminal %s', async (_name, end) => {
    const context = await atStartupQuestion();
    const worker = agentWorker(context.session.id, context.workerId);
    const states: string[] = [];
    h.manager.setGlobalActivityCallback((_sessionId, _workerId, state) => states.push(state));
    expect(worker.activityState).toBe('asking');

    await end(context);

    expect(worker.activityState).toBe('idle');
    expect(states).toEqual(['idle']);
  });

  it('resizes the screen model with the terminal', async () => {
    const { session, workerId } = await atStartupQuestion();
    const resize = spyOn(agentWorker(session.id, workerId).activityDetector!, 'resize');

    expect(h.manager.resizeWorker(session.id, workerId, 90, 40)).toBe(true);

    expect(resize).toHaveBeenCalledWith(90, 40);
  });
});

describe('SessionManager: reporting an agent that waits at a start-up question', () => {
  const onStartupQuestionWaiting = mock((_sessionId: string, _workerId: string) => {});
  installConversionHoldHarness({ onStartupQuestionWaiting });
  afterEach(() => {
    jest.useRealTimers();
    onStartupQuestionWaiting.mockClear();
  });

  it('calls the option with the session and worker the real detector found still waiting', async () => {
    const session = await createSession();
    const workerId = workerOfType(session, 'agent').id;
    const chunks = await fixture();

    jest.useFakeTimers();
    for (const chunk of chunks) ptyOf(session.id, workerId).simulateData(chunk);
    jest.advanceTimersByTime(300);
    jest.advanceTimersByTime(1);
    expect(onStartupQuestionWaiting).not.toHaveBeenCalled();
    jest.advanceTimersByTime(STARTUP_QUESTION_TODO_DELAY_MS);
    jest.useRealTimers();

    await until(async () => (await openTodos(session.id)).length === 1);
    expect(onStartupQuestionWaiting.mock.calls).toEqual([[session.id, workerId]]);
  });
});
