/**
 * Types for the timer (cron-like callback) feature.
 *
 * Two kinds, told apart by `kind`: an `interval` timer repeats (fireCount and the backoff step
 * restart from the base interval after a server restart); a `once` timer fires one time at a
 * given date and time and is then removed.
 * Agents use timers to receive periodic callbacks for monitoring delegated tasks, checking CI
 * status, etc., or one reminder on a date far ahead.
 */

interface TimerInfoBase {
  id: string;
  sessionId: string;
  workerId: string;
  /** Description of what to do when the timer fires */
  action: string;
  createdAt: string;
  lastFiredAt?: string;
  fireCount: number;
  /** ISO timestamp of the next fire */
  nextFireAt: string;
  /**
   * Set while the owning session is paused. For an interval timer `nextFireAt` is then the fire that
   * was pending when the pause began, re-armed with its remaining wait on resume; a one-shot keeps
   * `fireAt`, which a pause never moves.
   */
  suspendedAt?: string;
}

export interface IntervalTimerInfo extends TimerInfoBase {
  kind: 'interval';
  intervalSeconds: number;
  /** Multiplier applied to the wait after each fire; 1 = fixed interval */
  backoffFactor: number;
  /** Upper bound in seconds for the stretched wait */
  maxIntervalSeconds: number;
  /** The wait currently pending, in seconds */
  currentIntervalSeconds: number;
}

export interface OnceTimerInfo extends TimerInfoBase {
  kind: 'once';
  /** The moment it fires, UTC ISO 8601 with Z; equal to `nextFireAt` */
  fireAt: string;
}

export type TimerInfo = IntervalTimerInfo | OnceTimerInfo;
