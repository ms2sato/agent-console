/**
 * How SessionManager wires the start-up question TODO: the real detector arms it, and every way a worker's
 * terminal ends cancels it.
 */
import { describe, it, expect, jest, afterEach } from 'bun:test';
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
    `${import.meta.dir}/../agents/__tests__/fixtures/startup-trust-folder.json`,
  ).json();
  expect(chunks.length).toBeGreaterThan(0);
  return chunks;
};

const waits = () => h.manager['startupQuestionTodo']['waits'].size;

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
    jest.advanceTimersByTime(STARTUP_QUESTION_TODO_DELAY_MS);
    jest.useRealTimers();

    await until(async () => (await openTodos(session.id)).length === 1);
    expect((await openTodos(session.id))[0].id).toStartWith(`startup-question:${session.id}:${workerId}:`);
  });

  it.each([
    ['the terminal exits', async ({ pty }: Ended) => { await pty.simulateExit(1); }],
    ['the worker is deleted', async ({ session, workerId }: Ended) => { await h.manager.deleteWorker(session.id, workerId); }],
    ['the worker is restarted', async ({ session, workerId }: Ended) => { await h.manager.restartAgentWorker(session.id, workerId, 'fresh'); }],
    ['the session is paused', async ({ session }: Ended) => { await h.manager.pauseSession(session.id); }],
    ['the session is deleted', async ({ session }: Ended) => { await h.manager.deleteSession(session.id); }],
    ['the session is force deleted', async ({ session }: Ended) => { await h.manager.forceDeleteSession(session.id); }],
    ['the manager is disposed', async () => { h.manager.dispose(); }],
  ])('leaves no timer when %s', async (_name, end) => {
    const context = await atStartupQuestion();

    await end(context);

    expect(waits()).toBe(0);
  });
});
