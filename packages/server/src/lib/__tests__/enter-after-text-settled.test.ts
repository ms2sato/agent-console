import { describe, it, expect, beforeEach, afterEach, jest, mock } from 'bun:test';
import type { AgentActivityState } from '@agent-console/shared';
import { enterAfterTextSettled, hasVisibleOutput } from '../enter-after-text-settled.js';
import { NOTIFICATION_ENTER_DEFAULTS } from '../../services/pause-disposition.js';

/** The recorded kind of output that precedes the text: SI, a charset designation and a CSI. */
const ESCAPE_ONLY = '\x0f\x1b(B\x1b[0m\x1b[?25l\x1b]0;title\x07 \r\n';

describe('hasVisibleOutput', () => {
  it.each([
    ['nothing', ''],
    ['whitespace', ' \t\r\n'],
    ['SI, ESC ( B and a CSI', ESCAPE_ONLY],
    ['an OSC ended by ST', '\x1b]8;;http://example\x1b\\'],
    ['control characters', '\x07\x08\x7f\x9b'],
  ])('%s is not visible', (_name, chunk) => {
    expect(hasVisibleOutput(chunk)).toBe(false);
  });

  it.each([
    ['a letter', 'a'],
    ['text inside escapes', '\x1b[1mhi\x1b[0m'],
    ['a CSI cut by a chunk boundary', '1;2H'],
  ])('%s is visible', (_name, chunk) => {
    expect(hasVisibleOutput(chunk)).toBe(true);
  });
});

describe('NOTIFICATION_ENTER_DEFAULTS', () => {
  it('holds the specified times', () => {
    expect(NOTIFICATION_ENTER_DEFAULTS).toEqual({ minMs: 150, quietMs: 300, noEchoMs: 15_000, echoCapMs: 10_000 });
  });
});

describe('enterAfterTextSettled', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function start(opts: { writeEnter?: () => boolean } = {}) {
    const waiters = new Set<(chunk?: string) => void>();
    const state = { gone: false, mayWrite: true, activity: 'idle' as AgentActivityState };
    const writeEnter = mock(opts.writeEnter ?? (() => true));
    const info = mock((_context: object, _message: string) => {});
    const warn = mock((_context: object, _message: string) => {});
    const onDone = mock((_written: boolean) => {});
    const cancel = enterAfterTextSettled({
      waiters,
      timing: NOTIFICATION_ENTER_DEFAULTS,
      isTerminalGone: () => state.gone,
      mayWrite: () => state.mayWrite,
      activityState: () => state.activity,
      writeEnter,
      log: { info, warn },
      logContext: { sessionId: 's', workerId: 'w', kind: 'internal-timer', rowId: 'r' },
      onDone,
    });
    const print = (chunk?: string) => {
      for (const waiter of [...waiters]) waiter(chunk);
    };
    const advance = (ms: number) => jest.advanceTimersByTime(ms);
    const logged = () => [...info.mock.calls, ...warn.mock.calls].map(([context]) => context);
    return { waiters, state, writeEnter, info, warn, onDone, cancel, print, advance, logged };
  }

  /** The Enter was not there 1 ms earlier, is there now, and nothing is left behind. */
  function expectEnterAfter(t: ReturnType<typeof start>, ms: number) {
    t.advance(ms - 1);
    expect(t.writeEnter).not.toHaveBeenCalled();
    t.advance(1);
    expect(t.writeEnter).toHaveBeenCalledTimes(1);
    expect(t.waiters.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    t.advance(60_000);
    expect(t.writeEnter).toHaveBeenCalledTimes(1);
  }

  it('writes Enter 300 ms after the last chunk of visible output', () => {
    const t = start();
    t.print('text');
    t.advance(100);
    t.print('more');

    expectEnterAfter(t, 300);
    expect(t.onDone.mock.calls).toEqual([[true]]);
    expect(t.info.mock.calls.map(([context]) => context)).toEqual([
      { sessionId: 's', workerId: 'w', kind: 'internal-timer', rowId: 'r', enterReason: 'quiet', waitMs: 400 },
    ]);
    expect(t.warn).not.toHaveBeenCalled();
  });

  it('a chunk without a visible character restarts the quiet window once it has started', () => {
    const t = start();
    t.print('text');
    t.advance(200);
    t.print(ESCAPE_ONLY);

    expectEnterAfter(t, 300);
  });

  it('never writes Enter before the minimum, even when the quiet time is shorter', () => {
    const waiters = new Set<(chunk?: string) => void>();
    const writeEnter = mock(() => true);
    enterAfterTextSettled({
      waiters,
      timing: { ...NOTIFICATION_ENTER_DEFAULTS, quietMs: 10 },
      isTerminalGone: () => false,
      mayWrite: () => true,
      activityState: () => 'idle',
      writeEnter,
      log: { info: () => {}, warn: () => {} },
      logContext: { sessionId: 's', workerId: 'w', kind: 'internal-timer' },
      onDone: () => {},
    });
    for (const waiter of [...waiters]) waiter('text');

    jest.advanceTimersByTime(149);
    expect(writeEnter).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(writeEnter).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no output', undefined],
    ['escape-only output', ESCAPE_ONLY],
  ])('with %s writes Enter at 15000 ms, with no-echo at warn', (_name, chunk) => {
    const t = start();
    if (chunk) t.print(chunk);

    expectEnterAfter(t, 15_000);
    expect(t.warn.mock.calls.map(([context]) => context)).toEqual([
      expect.objectContaining({ enterReason: 'no-echo', waitMs: 15_000 }),
    ]);
    expect(t.info).not.toHaveBeenCalled();
  });

  it('escape-only chunks do not start the quiet window', () => {
    const t = start();
    t.print(ESCAPE_ONLY);
    t.advance(1_000);
    expect(t.writeEnter).not.toHaveBeenCalled();
    t.print('text');

    expectEnterAfter(t, 300);
  });

  it('with output never quiet writes Enter 10000 ms after the first visible output', () => {
    const t = start();
    t.advance(2_000);
    for (let elapsed = 0; elapsed < 9_800; elapsed += 200) {
      t.print('spin');
      t.advance(200);
    }
    t.print('spin');

    expectEnterAfter(t, 200);
    expect(t.logged()).toEqual([expect.objectContaining({ enterReason: 'echo-cap', waitMs: 12_000 })]);
    expect(t.warn).not.toHaveBeenCalled();
  });

  it('output first seen just before the no-echo limit is not cut short by it', () => {
    const t = start();
    t.advance(14_999);
    t.print('text');

    expectEnterAfter(t, 300);
    expect(t.logged()).toEqual([expect.objectContaining({ enterReason: 'quiet' })]);
  });

  it('writes no Enter while the agent is asking, and warns once', () => {
    const t = start();
    t.print('text');
    t.state.activity = 'asking';
    t.advance(60_000);

    expect(t.writeEnter).not.toHaveBeenCalled();
    expect(t.onDone.mock.calls).toEqual([[false]]);
    expect(t.warn.mock.calls.map(([context]) => context)).toEqual([
      expect.objectContaining({ enterReason: 'asking-skipped' }),
    ]);
    expect(t.info).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['the terminal is gone', (t: ReturnType<typeof start>) => { t.state.gone = true; }],
    ['nothing may be written', (t: ReturnType<typeof start>) => { t.state.mayWrite = false; }],
  ])('writes no Enter when %s at that moment', (_name, change) => {
    const t = start();
    t.print('text');
    change(t);
    t.advance(60_000);

    expect(t.writeEnter).not.toHaveBeenCalled();
    expect(t.onDone.mock.calls).toEqual([[false]]);
    expect(t.logged()).toEqual([expect.objectContaining({ enterReason: 'not-written' })]);
  });

  it.each([
    ['refused', () => false],
    ['throwing', () => { throw new Error('disposed'); }],
  ])('a %s Enter write is reported as not written', (_name, writeEnter) => {
    const t = start({ writeEnter });
    t.print('text');
    t.advance(300);

    expect(t.writeEnter).toHaveBeenCalledTimes(1);
    expect(t.onDone.mock.calls).toEqual([[false]]);
    expect(t.logged()).toEqual([expect.objectContaining({ enterReason: 'not-written' })]);
  });

  it('ends at once when the process is gone', () => {
    const t = start();
    t.state.gone = true;
    t.print();

    expect(t.onDone.mock.calls).toEqual([[false]]);
    expect(t.waiters.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a cancel leaves no timer and no waiter, writes and logs nothing, and reports once', () => {
    const t = start();
    t.print('text');
    t.cancel();
    t.cancel();
    t.advance(60_000);

    expect(t.writeEnter).not.toHaveBeenCalled();
    expect(t.onDone.mock.calls).toEqual([[false]]);
    expect(t.logged()).toEqual([]);
    expect(t.waiters.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});
