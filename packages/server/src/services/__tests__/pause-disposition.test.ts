import { describe, it, expect } from 'bun:test';
import { PTY_NOTIFICATION_KINDS, type PtyNotificationKind } from '@agent-console/shared';
import {
  PAUSE_DISPOSITION,
  DEFERRABLE_NOTIFICATION_KINDS,
  MAX_DEFERRED_NOTIFICATIONS_PER_SESSION,
  REFUSAL_DISPOSITION,
  NOTIFICATION_RETRY_DEFAULTS,
  NOTIFICATION_IDLE_GATE_DEFAULTS,
  NOTIFICATION_ENTER_DEFAULTS,
  type PauseDisposition,
} from '../pause-disposition.js';
import { NOTIFICATION_ENTER_DELAY_MS } from '../../lib/pty-notification.js';

// Type pins: every PtyNotificationKind has a row, and no row is extra. `Assert<false>` is a
// TS2344 error, so drift fails `tsc`. Reach (measured with `bun run typecheck`): deleting the
// 'internal-timer' row fails _EveryKindHasARow (TS2344 on that alias) in addition to the table's
// own `satisfies`; adding a 'bogus-kind' row fails _NoExtraRow (TS2344) in addition to the
// excess-property error.
type Assert<T extends true> = T;
type _EveryKindHasARow = Assert<PtyNotificationKind extends keyof typeof PAUSE_DISPOSITION ? true : false>;
type _NoExtraRow = Assert<keyof typeof PAUSE_DISPOSITION extends PtyNotificationKind ? true : false>;
type _EveryKindHasARefusalRow = Assert<PtyNotificationKind extends keyof typeof REFUSAL_DISPOSITION ? true : false>;
type _NoExtraRefusalRow = Assert<keyof typeof REFUSAL_DISPOSITION extends PtyNotificationKind ? true : false>;
export type _PauseDispositionPins = [_EveryKindHasARow, _NoExtraRow, _EveryKindHasARefusalRow, _NoExtraRefusalRow];

describe('PAUSE_DISPOSITION', () => {
  it('has exactly the PTY_NOTIFICATION_KINDS as keys (as a set)', () => {
    expect(new Set(Object.keys(PAUSE_DISPOSITION))).toEqual(new Set(PTY_NOTIFICATION_KINDS));
  });

  it('every value is one of the three dispositions', () => {
    const allowed: PauseDisposition[] = ['defer', 'suspended-at-source', 'live-only'];
    for (const value of Object.values(PAUSE_DISPOSITION)) {
      expect(allowed).toContain(value);
    }
  });

  it('derives the eight deferrable kinds, literally', () => {
    const expected: PtyNotificationKind[] = [
      'inbound-event',
      'internal-message',
      'internal-process',
      'internal-todo-resolved',
      'internal-todo-comment',
      'internal-worker-interrupted',
      'internal-paused-digest',
      'internal-restart-prompt',
    ];
    expect([...DEFERRABLE_NOTIFICATION_KINDS].sort()).toEqual(expected.sort());
  });

  it('timers and conditional wakeups are suspended at source, not deferred', () => {
    expect(PAUSE_DISPOSITION['internal-timer']).toBe('suspended-at-source');
    expect(PAUSE_DISPOSITION['internal-conditional-wakeup']).toBe('suspended-at-source');
  });

  it('the three direct-writer kinds are live-only', () => {
    expect(PAUSE_DISPOSITION['internal-review-comment']).toBe('live-only');
    expect(PAUSE_DISPOSITION['internal-reviewed']).toBe('live-only');
    expect(PAUSE_DISPOSITION['internal-agent-spawn-failed']).toBe('live-only');
  });

  it('the per-session cap is 100', () => {
    expect(MAX_DEFERRED_NOTIFICATIONS_PER_SESSION).toBe(100);
  });
});

describe('REFUSAL_DISPOSITION', () => {
  it('is fail for exactly the three live-only kinds and queue for the other ten', () => {
    const table: Record<string, string> = REFUSAL_DISPOSITION;
    expect(Object.keys(table).filter((k) => table[k] === 'fail').sort()).toEqual([
      'internal-agent-spawn-failed',
      'internal-review-comment',
      'internal-reviewed',
    ]);
    expect(Object.keys(table).filter((k) => table[k] === 'queue')).toHaveLength(10);
    expect(new Set(Object.keys(table))).toEqual(new Set(PTY_NOTIFICATION_KINDS));
  });
});

describe('NOTIFICATION_IDLE_GATE_DEFAULTS', () => {
  it('wants 2 s without output and 30 s after an answered prompt, and types a held notice to a busy agent 120 s after it was recorded', () => {
    expect(NOTIFICATION_IDLE_GATE_DEFAULTS).toEqual({ maxWaitMs: 120_000, quietMs: 2_000, answerQuietMs: 30_000 });
  });
});

describe('NOTIFICATION_ENTER_DEFAULTS', () => {
  const { minMs, quietMs, noEchoMs, echoCapMs } = NOTIFICATION_ENTER_DEFAULTS;

  it('holds the specified times', () => {
    expect(NOTIFICATION_ENTER_DEFAULTS).toEqual({ minMs: 150, quietMs: 300, noEchoMs: 15_000, echoCapMs: 10_000 });
  });

  it('never writes Enter sooner than the fixed delay used where output is not watched', () => {
    expect(minMs).toBeGreaterThanOrEqual(NOTIFICATION_ENTER_DELAY_MS);
    // The quiet window alone already covers the minimum.
    expect(quietMs).toBeGreaterThanOrEqual(minMs);
  });

  it('waits for a first output well past the slowest one measured, and ends a never-quiet one after it too', () => {
    // The latest a notice's text was shown after its write, measured with Claude Code on a CPU-limited host.
    const slowestEchoMs = 4_400;
    expect(noEchoMs).toBeGreaterThan(2 * slowestEchoMs);
    expect(echoCapMs).toBeGreaterThan(2 * slowestEchoMs);
  });
});

describe('NOTIFICATION_RETRY_DEFAULTS', () => {
  it('checks a PTY worker every 60 s and retries an embedded one 1, 5 and 30 minutes after the first refusal', () => {
    expect(NOTIFICATION_RETRY_DEFAULTS).toEqual({
      ptyMs: 60_000,
      embeddedOffsetsMs: [60_000, 5 * 60_000, 30 * 60_000],
    });
  });
});
