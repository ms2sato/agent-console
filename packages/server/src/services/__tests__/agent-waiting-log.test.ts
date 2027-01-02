import { describe, it, expect, beforeEach, afterEach, jest, setSystemTime, spyOn } from 'bun:test';
import type { AgentActivityState } from '@agent-console/shared';
import { rootLogger } from '../../lib/logger.js';
import { AgentWaitingLog, AGENT_WAITING_PERIOD_MS } from '../agent-waiting-log.js';

const SESSION = 's1';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe('AgentWaitingLog', () => {
  let warn: ReturnType<typeof spyOn<typeof rootLogger, 'warn'>>;
  let info: ReturnType<typeof spyOn<typeof rootLogger, 'info'>>;
  let agents: Map<string, string>;
  let startup: boolean;
  let subject: AgentWaitingLog;

  const linesOf = (spy: typeof warn | typeof info, event: string) =>
    spy.mock.calls.filter((call) => (call[0] as { event?: string }).event === event);
  const waiting = () => linesOf(warn, 'agent_worker_waiting').map((call) => call[0] as unknown);
  const ended = () => linesOf(info, 'agent_worker_waiting_ended').map((call) => call[0] as unknown);

  const report = (state: AgentActivityState, workerId = 'w1') =>
    subject.observe(SESSION, workerId, state, () => startup);
  const advance = (ms: number) => jest.advanceTimersByTime(ms);

  beforeEach(() => {
    jest.useFakeTimers();
    setSystemTime(new Date('2026-12-27T00:00:00.000Z'));
    warn = spyOn(rootLogger, 'warn');
    info = spyOn(rootLogger, 'info');
    agents = new Map([['w1', 'agent-a'], ['w2', 'agent-b']]);
    startup = false;
    subject = new AgentWaitingLog({ getAgentId: (_sessionId, workerId) => agents.get(workerId) });
  });

  afterEach(() => {
    subject.dispose();
    warn.mockRestore();
    info.mockRestore();
    jest.useRealTimers();
    setSystemTime();
  });

  it('uses a period of five minutes', () => {
    expect(AGENT_WAITING_PERIOD_MS).toBe(5 * MINUTE);
  });

  it('logs nothing when the worker leaves asking at 4 min 59 s', () => {
    report('asking');
    advance(5 * MINUTE - SECOND);
    report('idle');
    advance(10 * MINUTE);

    expect(waiting()).toEqual([]);
    expect(ended()).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('logs one warn line with fixed fields after five minutes of asking', () => {
    report('asking');
    advance(5 * MINUTE);

    // toEqual: no title, path, command or screen text may travel with the line.
    expect(waiting()).toEqual([
      { event: 'agent_worker_waiting', sessionId: SESSION, workerId: 'w1', agentId: 'agent-a', minutes: 5, startupQuestion: false },
    ]);
    expect(linesOf(warn, 'agent_worker_waiting')[0]?.[1]).toBe('Agent worker waiting for a person');
  });

  it('logs a second warn line with minutes 10 after ten minutes', () => {
    report('asking');
    advance(10 * MINUTE);

    expect(waiting()).toMatchObject([{ minutes: 5 }, { minutes: 10 }]);
  });

  it('has logged only one line at 9 min 59 s', () => {
    report('asking');
    advance(10 * MINUTE - SECOND);

    expect(waiting()).toMatchObject([{ minutes: 5 }]);
  });

  it('counts two spells apart when the worker is active for one report', () => {
    report('asking');
    advance(4 * MINUTE);
    report('active');
    report('asking');
    advance(5 * MINUTE - SECOND);
    expect(waiting()).toEqual([]);
    advance(SECOND);

    expect(waiting()).toMatchObject([{ minutes: 5 }]);
    expect(ended()).toEqual([]);
  });

  it('does not restart or add a timer on a repeated asking report', () => {
    report('asking');
    advance(3 * MINUTE);
    report('asking');
    expect(jest.getTimerCount()).toBe(1);
    advance(2 * MINUTE);

    expect(waiting()).toHaveLength(1);
  });

  it('warns at 5 and 10 and reports 12 minutes when the worker goes idle', () => {
    report('asking');
    advance(12 * MINUTE);
    report('idle');
    advance(10 * MINUTE);

    expect(waiting()).toMatchObject([{ minutes: 5 }, { minutes: 10 }]);
    expect(ended()).toEqual([
      { event: 'agent_worker_waiting_ended', sessionId: SESSION, workerId: 'w1', agentId: 'agent-a', minutes: 12, ended: 'state-changed' },
    ]);
    expect(linesOf(info, 'agent_worker_waiting_ended')[0]?.[1]).toBe('Agent worker no longer waiting');
  });

  it('rounds the minutes of an ended spell down', () => {
    report('asking');
    advance(8 * MINUTE - SECOND);
    report('unknown');

    expect(ended()).toMatchObject([{ minutes: 7 }]);
  });

  it('logs nothing when the terminal is detached at 3 minutes', () => {
    report('asking');
    advance(3 * MINUTE);
    subject.cancel('w1');
    advance(10 * MINUTE);

    expect(waiting()).toEqual([]);
    expect(ended()).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('warns and then reports terminal-ended when the terminal is detached at 7 minutes', () => {
    report('asking');
    advance(7 * MINUTE);
    subject.cancel('w1');
    advance(10 * MINUTE);

    expect(waiting()).toMatchObject([{ minutes: 5 }]);
    expect(ended()).toMatchObject([{ minutes: 7, ended: 'terminal-ended' }]);
  });

  it('ends a spell once, not again for a later report', () => {
    report('asking');
    advance(5 * MINUTE);
    subject.cancel('w1');
    report('idle');

    expect(ended()).toHaveLength(1);
  });

  it('counts two workers of one session apart', () => {
    report('asking', 'w1');
    advance(2 * MINUTE);
    report('asking', 'w2');
    advance(3 * MINUTE);
    expect(waiting()).toMatchObject([{ workerId: 'w1', agentId: 'agent-a' }]);
    report('idle', 'w1');
    advance(2 * MINUTE);

    expect(waiting()).toMatchObject([{ workerId: 'w1' }, { workerId: 'w2', agentId: 'agent-b', minutes: 5 }]);
    expect(ended()).toMatchObject([{ workerId: 'w1' }]);
  });

  it('starts the spell of an already asking worker at the first report it sees', () => {
    advance(30 * MINUTE);
    report('asking');
    advance(5 * MINUTE - SECOND);
    expect(waiting()).toEqual([]);
    advance(SECOND);

    expect(waiting()).toMatchObject([{ minutes: 5 }]);
  });

  it('reads startupQuestion at the moment of each line', () => {
    report('asking');
    startup = true;
    advance(5 * MINUTE);
    startup = false;
    advance(5 * MINUTE);

    expect(waiting()).toMatchObject([{ startupQuestion: true }, { startupQuestion: false }]);
  });

  it('logs nothing for a worker that is not a terminal agent', () => {
    report('asking', 'terminal-or-embedded');
    expect(jest.getTimerCount()).toBe(0);
    advance(10 * MINUTE);

    expect(waiting()).toEqual([]);
  });

  it('never fires a timer armed before dispose', () => {
    report('asking');
    subject.dispose();
    expect(jest.getTimerCount()).toBe(0);
    advance(10 * MINUTE);

    expect(waiting()).toEqual([]);
  });

  it('logs no ended line at or after dispose, and arms nothing afterwards', () => {
    report('asking');
    advance(5 * MINUTE);
    subject.dispose();
    subject.cancel('w1');
    report('idle');
    report('asking');
    advance(10 * MINUTE);

    expect(ended()).toEqual([]);
    expect(waiting()).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('takes the period from its option, for the first line and for the repeats', () => {
    subject.dispose();
    subject = new AgentWaitingLog({ getAgentId: () => 'agent-a', periodMs: 2 * SECOND });
    report('asking');
    advance(4 * SECOND);

    expect(waiting()).toMatchObject([{ minutes: 0 }, { minutes: 0 }]);
  });
});
