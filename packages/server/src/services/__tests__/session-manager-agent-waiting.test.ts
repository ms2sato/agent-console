/**
 * How SessionManager wires the agent-waiting log: the real detector starts a spell, and every way a
 * worker's terminal ends closes it.
 */
import { describe, it, expect, jest, afterEach, beforeEach, spyOn } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  createSession,
  workerOfType,
  ptyOf,
} from './conversion-hold-harness.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import { rootLogger } from '../../lib/logger.js';
import { AGENT_WAITING_PERIOD_MS } from '../agent-waiting-log.js';

const fixture = async (name: string): Promise<string[]> => {
  const { chunks }: { chunks: string[] } = await Bun.file(
    `${import.meta.dir}/../agents/__tests__/fixtures/${name}.json`,
  ).json();
  expect(chunks.length).toBeGreaterThan(0);
  return chunks;
};

const DETECTOR_DEBOUNCE_MS = 300;
// The screen read behind the debounce waits for the terminal model's queued writes, on a timer.
const SCREEN_READ_MS = 10;
const spells = () => h.manager['agentWaitingLog']['spells'].size;

describe('SessionManager: the agent-waiting log', () => {
  installConversionHoldHarness();

  let warn: ReturnType<typeof spyOn<typeof rootLogger, 'warn'>>;
  let info: ReturnType<typeof spyOn<typeof rootLogger, 'info'>>;

  beforeEach(() => {
    warn = spyOn(rootLogger, 'warn');
    info = spyOn(rootLogger, 'info');
  });

  afterEach(() => {
    warn.mockRestore();
    info.mockRestore();
    jest.useRealTimers();
  });

  const linesOf = (spy: typeof warn | typeof info, event: string) =>
    spy.mock.calls
      .map((call): unknown => call[0])
      .filter((fields) => typeof fields === 'object' && fields !== null && 'event' in fields && fields.event === event);
  const waiting = () => linesOf(warn, 'agent_worker_waiting');
  const ended = () => linesOf(info, 'agent_worker_waiting_ended');

  /** A session whose agent terminal shows the given screen, read by the real detector, with fake timers on. */
  async function asking(screen = 'screen-bash-120x30') {
    const session = await createSession();
    const workerId = workerOfType(session, 'agent').id;
    const chunks = await fixture(screen);
    const pty = ptyOf(session.id, workerId);
    jest.useFakeTimers();
    for (const chunk of chunks) pty.simulateData(chunk);
    jest.advanceTimersByTime(DETECTOR_DEBOUNCE_MS + SCREEN_READ_MS);
    expect(spells()).toBe(1);
    return { session, workerId, pty };
  }

  type Asking = Awaited<ReturnType<typeof asking>>;

  it('logs the line for a permission prompt the real detector reads', async () => {
    const { session, workerId } = await asking();

    jest.advanceTimersByTime(AGENT_WAITING_PERIOD_MS);

    expect(waiting()).toEqual([
      {
        event: 'agent_worker_waiting',
        sessionId: session.id,
        workerId,
        agentId: 'claude-code-builtin',
        minutes: 5,
        startupQuestion: false,
      },
    ]);
  });

  it('marks a start-up question', async () => {
    await asking('screen-trustfolder-no-120x30');

    jest.advanceTimersByTime(AGENT_WAITING_PERIOD_MS);

    expect(waiting()).toMatchObject([{ startupQuestion: true }]);
  });

  const endings: Array<[string, (context: Asking) => Promise<unknown>]> = [
    ['the terminal exits', ({ pty }) => pty.simulateExit(1)],
    ['the worker is deleted', ({ session, workerId }) => h.manager.deleteWorker(session.id, workerId)],
    ['the worker is restarted', ({ session, workerId }) => h.manager.restartAgentWorker(session.id, workerId, 'fresh')],
    ['the session is paused', ({ session }) => h.manager.pauseSession(session.id, 'user')],
    ['the session is deleted', ({ session }) => h.manager.deleteSession(session.id)],
    ['the session is force deleted', ({ session }) => h.manager.forceDeleteSession(session.id)],
  ];

  // The endings need real timers, which drops the fake interval: only the spell map can tell that it was cleared.
  async function endOnRealTimers(end: () => Promise<unknown>): Promise<void> {
    jest.useRealTimers();
    await end();
  }

  it.each(endings)('reports terminal-ended after a warn line when %s', async (_name, end) => {
    const context = await asking();
    jest.advanceTimersByTime(AGENT_WAITING_PERIOD_MS);

    await endOnRealTimers(() => end(context));

    expect(ended()).toMatchObject([{ workerId: context.workerId, ended: 'terminal-ended' }]);
    expect(waiting()).toHaveLength(1);
    expect(spells()).toBe(0);
  });

  it.each(endings)('leaves no spell and no line when %s at 3 minutes', async (_name, end) => {
    const context = await asking();
    jest.advanceTimersByTime(3 * 60_000);

    await endOnRealTimers(() => end(context));

    expect(spells()).toBe(0);
    expect(waiting()).toEqual([]);
    expect(ended()).toEqual([]);
  });

  it('logs nothing at shutdown, also when the terminal ends afterwards', async () => {
    const { pty } = await asking();
    jest.advanceTimersByTime(AGENT_WAITING_PERIOD_MS);

    h.manager.dispose();
    await pty.simulateExit(1);
    jest.advanceTimersByTime(AGENT_WAITING_PERIOD_MS);

    expect(waiting()).toHaveLength(1);
    expect(ended()).toEqual([]);
  });

  it('logs nothing for a terminal worker', async () => {
    const session = await createSession();
    const terminal = await h.manager.createWorker(session.id, { type: 'terminal' });
    const chunks = await fixture('screen-bash-120x30');
    const worker = h.manager.getWorker(session.id, terminal!.id);
    if (worker?.type !== 'terminal') throw new Error('no terminal worker');
    const pty = worker.pty as MockPty;
    jest.useFakeTimers();

    for (const chunk of chunks) pty.simulateData(chunk);
    jest.advanceTimersByTime(DETECTOR_DEBOUNCE_MS + SCREEN_READ_MS + AGENT_WAITING_PERIOD_MS);

    expect(waiting()).toEqual([]);
  });
});
