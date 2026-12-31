import type { IntervalTimerInfo, OnceTimerInfo, TimerInfo } from '@agent-console/shared';
import type { TimerRecord, TimerRepository } from '../repositories/timer-repository.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('timer-manager');

export const MIN_INTERVAL_SECONDS = 10;
export const MAX_INTERVAL_SECONDS = 86400;
export const MAX_TIMERS_PER_SESSION = 20;
export const MIN_BACKOFF_FACTOR = 1;
export const MAX_BACKOFF_FACTOR = 10;
export const MIN_ONCE_LEAD_SECONDS = 10;
export const MAX_ONCE_LEAD_DAYS = 366;
/**
 * The longest single `setTimeout` wait. A delay above 2^31-1 ms (24.8 days) makes the runtime fire at
 * once, so a one-shot farther out than this re-arms on each wake and compares the wall clock.
 */
export const MAX_ARM_MS = 24 * 60 * 60 * 1000;
/** A one-shot that fires this long or longer after its `fireAt` is reported as late. */
export const LATE_THRESHOLD_MS = 60 * 1000;
/** The wait before the next delivery attempt of a one-shot whose last attempt asked for a retry. */
export const ONCE_RETRY_MS = 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

const FIRE_AT_FORMAT_ERROR =
  'fireAt must be an ISO 8601 date and time with Z or an offset, for example 2027-01-05T09:00:00+09:00.';
const FIRE_AT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export const ONCE_TIMER_RESET_REFUSED = 'A one-shot timer cannot be reset. Delete it and create a new one.';

/** What saving a new timer's row came to: written, failed, or there is no repository to write to. */
export type TimerSaveOutcome = 'saved' | 'failed' | 'volatile';

/**
 * How a delivery attempt ended. A one-shot is removed on 'delivered', removed with a warning on 'gone'
 * (no such worker), 'worker-removed' (the worker was removed from a session that is live) or 'unsupported'
 * (the worker may not receive notifications), and tried again later on 'retry'. An interval timer is
 * removed on 'worker-removed' or 'unsupported' only; after any other outcome it keeps ticking ('gone' also
 * covers a worker that only looks absent).
 */
export type OnceDeliveryOutcome = 'delivered' | 'retry' | 'gone' | 'worker-removed' | 'unsupported';

/** What `onTick` is told besides the timer: a one-shot reports whether it fired 60 s or more after `fireAt`. */
export interface TimerFire {
  late: boolean;
}

interface StoredBase {
  handle: ReturnType<typeof setTimeout> | undefined;
  /**
   * Set while the owning session is paused; the pending fire's remaining wait. A one-shot ignores
   * `remainingMs` on resume and recomputes the wait from `fireAt`, so a pause never moves its fire time.
   */
  suspended?: { at: string; remainingMs: number };
}

interface StoredIntervalTimer extends StoredBase {
  info: IntervalTimerInfo;
  /** Fires since creation, restore or the last reset; runtime state, never persisted. */
  step: number;
}

interface StoredOnceTimer extends StoredBase {
  info: OnceTimerInfo;
  /** True from the moment a delivery attempt is handed to `onTick` until its outcome is settled. */
  inFlight?: boolean;
}

type StoredTimer = StoredIntervalTimer | StoredOnceTimer;

function isOnce(stored: StoredTimer): stored is StoredOnceTimer {
  return stored.info.kind === 'once';
}

/**
 * Parse a `fireAt` input and check it against the clock: ISO 8601 with `Z` or an offset, a real
 * calendar date (a parser that rolls 2027-02-30 into March must not pass), at least 10 seconds and at
 * most 366 days ahead of `nowMs`. Returns the instant as UTC ISO 8601 with `Z`.
 */
export function parseFireAt(value: string, nowMs: number): string {
  const m = FIRE_AT_PATTERN.exec(value);
  if (!m) {
    throw new Error(FIRE_AT_FORMAT_ERROR);
  }
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [
    number, number, number, number, number,
  ];
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const millis = m[7] === undefined ? 0 : Number(m[7].padEnd(3, '0'));
  const offsetHours = m[9] === undefined ? 0 : Number(m[9]);
  const offsetMinutes = m[10] === undefined ? 0 : Number(m[10]);
  const offsetSign = m[8] === '-' ? -1 : 1;

  // Read the digits as UTC wall-clock fields, then check they survive a round trip: a field that rolled
  // over (day 30 of February, hour 24, second 60) comes back different.
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const wall = new Date(wallMs);
  const roundTrips =
    year >= 100 &&
    offsetHours <= 23 &&
    offsetMinutes <= 59 &&
    wall.getUTCFullYear() === year &&
    wall.getUTCMonth() === month - 1 &&
    wall.getUTCDate() === day &&
    wall.getUTCHours() === hour &&
    wall.getUTCMinutes() === minute &&
    wall.getUTCSeconds() === second &&
    wall.getUTCMilliseconds() === millis;
  if (!roundTrips) {
    throw new Error(`fireAt is not a real date: ${value}.`);
  }

  const instantMs = wallMs - offsetSign * (offsetHours * 60 + offsetMinutes) * 60 * 1000;
  const leadMs = instantMs - nowMs;
  if (leadMs < MIN_ONCE_LEAD_SECONDS * 1000) {
    throw new Error(`fireAt must be at least ${MIN_ONCE_LEAD_SECONDS} seconds in the future.`);
  }
  if (leadMs > MAX_ONCE_LEAD_DAYS * DAY_MS) {
    throw new Error(`fireAt must be within ${MAX_ONCE_LEAD_DAYS} days.`);
  }
  return new Date(instantMs).toISOString();
}

interface CreateTimerCommon {
  sessionId: string;
  workerId: string;
  action: string;
}

export interface CreateIntervalTimerParams extends CreateTimerCommon {
  intervalSeconds: number;
  backoffFactor?: number;
  maxIntervalSeconds?: number;
}

export interface CreateOnceTimerParams extends CreateTimerCommon {
  /** ISO 8601 with Z or an offset; see {@link parseFireAt} */
  fireAt: string;
}

/**
 * The wait, in seconds, before fire number `step + 1`: `base * factor ** step`
 * rounded up and capped at `max`. `step` 0 is always `base`; factor 1 is always
 * `base`. A `factor ** step` that overflows to Infinity is absorbed by the cap.
 */
export function computeEffectiveIntervalSeconds(
  base: number,
  factor: number,
  max: number,
  step: number,
): number {
  return Math.min(Math.ceil(base * factor ** step), max);
}

/**
 * The tick callback. It resolves to the outcome of the delivery attempt (see
 * {@link OnceDeliveryOutcome}); a callback returning nothing counts as delivered.
 */
export type TimerTick = (timer: TimerInfo, fire: TimerFire) => void | Promise<OnceDeliveryOutcome>;

export class TimerManager {
  private timers = new Map<string, StoredTimer>();
  /** Ids {@link disposeAll} dropped from memory: those timers were not deleted. */
  private readonly disposedIds = new Set<string>();
  private onTick: TimerTick;

  constructor(
    onTick: TimerTick,
    private repository?: TimerRepository,
  ) {
    this.onTick = onTick;
  }

  createTimer(params: CreateIntervalTimerParams): IntervalTimerInfo;
  createTimer(params: CreateOnceTimerParams): OnceTimerInfo;
  createTimer(params: CreateIntervalTimerParams | CreateOnceTimerParams): TimerInfo {
    if ('fireAt' in params) {
      return this.createOnceTimer(params);
    }
    return this.createIntervalTimerCore(params).timer;
  }

  private createOnceTimer(params: CreateOnceTimerParams): OnceTimerInfo {
    const { sessionId, workerId, action } = params;
    const fireAt = parseFireAt(params.fireAt, Date.now());
    this.assertSessionHasRoom(sessionId);

    const id = crypto.randomUUID();
    const info: OnceTimerInfo = {
      kind: 'once',
      id,
      sessionId,
      workerId,
      action,
      createdAt: new Date().toISOString(),
      fireCount: 0,
      fireAt,
      nextFireAt: fireAt,
    };
    const stored: StoredOnceTimer = { info, handle: undefined };
    this.timers.set(id, stored);
    this.armOnce(stored);
    this.persistNewTimer({ kind: 'once', id, sessionId, workerId, action, createdAt: info.createdAt, fireAt });
    logger.info({ timerId: id, sessionId, workerId, fireAt }, 'One-shot timer created');

    return { ...info };
  }

  /**
   * Start saving a new timer's row. The returned promise settles with what happened and never rejects;
   * a failed save is logged and leaves a volatile timer. Plain `createTimer` callers do not wait on it.
   */
  private persistNewTimer(record: TimerRecord): Promise<TimerSaveOutcome> {
    if (!this.repository) {
      return Promise.resolve('volatile');
    }
    return this.repository.save(record).then(
      (): TimerSaveOutcome => 'saved',
      (err): TimerSaveOutcome => {
        logger.warn({ timerId: record.id, err }, 'Failed to persist timer, continuing as volatile');
        return 'failed';
      },
    );
  }

  /**
   * Create an interval timer together with the outcome of saving its row, so a caller that must not
   * act on a timer that would be lost at the next restart (the bootstrap, before it writes a binding)
   * reads the outcome from what `createTimer` itself started rather than asking afterwards. `saved`
   * never rejects.
   */
  createIntervalTimerWithSave(params: CreateIntervalTimerParams): { timer: IntervalTimerInfo; saved: Promise<TimerSaveOutcome> } {
    return this.createIntervalTimerCore(params);
  }

  /**
   * Delete a timer and wait for its row to be gone: true when the row is deleted (or there is no
   * repository), false when the delete failed, in which case the row survives and the timer returns
   * at the next restart. `deleteTimer` stays fire-and-forget for ordinary callers. A timer that is no
   * longer in memory still gets its row deleted.
   */
  async deleteTimerAwaitingRow(timerId: string): Promise<boolean> {
    const stored = this.timers.get(timerId);
    if (stored) {
      clearTimeout(stored.handle);
      this.timers.delete(timerId);
    }
    if (!this.repository) return true;
    try {
      await this.repository.delete(timerId);
      return true;
    } catch (err) {
      logger.warn({ timerId, err }, 'Failed to delete persisted timer');
      return false;
    }
  }

  private assertSessionHasRoom(sessionId: string): void {
    const sessionTimerCount = this.listTimers(sessionId).length;
    if (sessionTimerCount >= MAX_TIMERS_PER_SESSION) {
      throw new Error(
        `Session ${sessionId} already has ${sessionTimerCount} timers (max ${MAX_TIMERS_PER_SESSION})`
      );
    }
  }

  private createIntervalTimerCore(params: CreateIntervalTimerParams): { timer: IntervalTimerInfo; saved: Promise<TimerSaveOutcome> } {
    const { sessionId, workerId, intervalSeconds, action } = params;
    const backoffFactor = params.backoffFactor ?? MIN_BACKOFF_FACTOR;

    if (intervalSeconds < MIN_INTERVAL_SECONDS) {
      throw new Error(
        `Interval ${intervalSeconds}s is below minimum of ${MIN_INTERVAL_SECONDS}s`
      );
    }
    if (intervalSeconds > MAX_INTERVAL_SECONDS) {
      throw new Error(
        `Interval ${intervalSeconds}s exceeds maximum of ${MAX_INTERVAL_SECONDS}s`
      );
    }

    if (
      !Number.isFinite(backoffFactor) ||
      backoffFactor < MIN_BACKOFF_FACTOR ||
      backoffFactor > MAX_BACKOFF_FACTOR
    ) {
      throw new Error(
        `backoffFactor ${backoffFactor} must be between ${MIN_BACKOFF_FACTOR} and ${MAX_BACKOFF_FACTOR}`
      );
    }
    if (params.maxIntervalSeconds !== undefined) {
      if (backoffFactor === MIN_BACKOFF_FACTOR) {
        throw new Error('maxIntervalSeconds has no effect without backoffFactor > 1');
      }
      if (!Number.isInteger(params.maxIntervalSeconds)) {
        throw new Error(`maxIntervalSeconds ${params.maxIntervalSeconds} must be an integer`);
      }
      if (params.maxIntervalSeconds < intervalSeconds) {
        throw new Error(
          `maxIntervalSeconds ${params.maxIntervalSeconds}s is below intervalSeconds ${intervalSeconds}s`
        );
      }
      if (params.maxIntervalSeconds > MAX_INTERVAL_SECONDS) {
        throw new Error(
          `maxIntervalSeconds ${params.maxIntervalSeconds}s exceeds maximum of ${MAX_INTERVAL_SECONDS}s`
        );
      }
    }
    const maxIntervalSeconds = params.maxIntervalSeconds ?? MAX_INTERVAL_SECONDS;

    this.assertSessionHasRoom(sessionId);

    const id = crypto.randomUUID();
    const info: IntervalTimerInfo = {
      kind: 'interval',
      id,
      sessionId,
      workerId,
      intervalSeconds,
      action,
      createdAt: new Date().toISOString(),
      fireCount: 0,
      backoffFactor,
      maxIntervalSeconds,
      currentIntervalSeconds: intervalSeconds,
      nextFireAt: '',
    };

    this.timers.set(id, this.startChain(info));
    const saved = this.persistNewTimer({
      kind: 'interval',
      id: info.id,
      sessionId: info.sessionId,
      workerId: info.workerId,
      intervalSeconds: info.intervalSeconds,
      action: info.action,
      createdAt: info.createdAt,
      backoffFactor: info.backoffFactor,
      maxIntervalSeconds: info.maxIntervalSeconds,
    });
    logger.info(
      { timerId: id, sessionId, workerId, intervalSeconds, backoffFactor, maxIntervalSeconds },
      'Timer created'
    );

    return { timer: { ...info }, saved };
  }

  deleteTimer(timerId: string): boolean {
    const stored = this.timers.get(timerId);
    if (!stored) {
      return false;
    }

    clearTimeout(stored.handle);
    this.timers.delete(timerId);
    if (this.repository) {
      this.repository.delete(timerId).catch((err) => {
        logger.warn({ timerId, err }, 'Failed to delete persisted timer');
      });
    }
    logger.info({ timerId }, 'Timer deleted');
    return true;
  }

  /**
   * Return a timer to its base interval: the next wait is `intervalSeconds`
   * from now and the backoff starts over. `fireCount` is kept. On a timer
   * without backoff this simply restarts the wait from now. A one-shot has no
   * interval to return to: resetting it throws.
   */
  resetTimer(timerId: string): IntervalTimerInfo | undefined {
    const stored = this.timers.get(timerId);
    if (!stored) {
      return undefined;
    }
    if (isOnce(stored)) {
      throw new Error(ONCE_TIMER_RESET_REFUSED);
    }

    clearTimeout(stored.handle);
    if (stored.suspended) {
      stored.step = 0;
      stored.info.currentIntervalSeconds = stored.info.intervalSeconds;
      stored.suspended.remainingMs = stored.info.intervalSeconds * 1000;
      stored.info.nextFireAt = new Date(
        Date.now() + stored.suspended.remainingMs,
      ).toISOString();
      logger.info({ timerId }, 'Suspended timer reset to base interval');
      return { ...stored.info };
    }
    const restarted = this.startChain(stored.info);
    this.timers.set(timerId, restarted);
    logger.info({ timerId }, 'Timer reset to base interval');
    return { ...restarted.info };
  }

  getTimer(timerId: string): TimerInfo | undefined {
    const stored = this.timers.get(timerId);
    return stored ? { ...stored.info } : undefined;
  }

  listTimers(sessionId?: string): TimerInfo[] {
    const all = Array.from(this.timers.values(), (stored) => ({ ...stored.info }));
    if (sessionId === undefined) {
      return all;
    }
    return all.filter((info) => info.sessionId === sessionId);
  }

  deleteTimersBySession(sessionId: string): number {
    let count = 0;
    for (const [id, stored] of this.timers) {
      if (stored.info.sessionId === sessionId) {
        clearTimeout(stored.handle);
        this.timers.delete(id);
        count += 1;
      }
    }
    if (count > 0) {
      logger.info({ sessionId, count }, 'Deleted timers for session');
    }
    if (this.repository && count > 0) {
      this.repository.deleteBySessionId(sessionId).catch((err) => {
        logger.warn({ sessionId, err }, 'Failed to delete persisted timers for session');
      });
    }
    return count;
  }

  /**
   * Remove a session's persisted timer rows whether or not any timer of that
   * session is in memory. Arms and cancels nothing: in-memory timers belong to
   * `deleteTimersBySession`.
   */
  async deletePersistedTimersBySession(sessionId: string): Promise<void> {
    await this.repository?.deleteBySessionId(sessionId);
  }

  /**
   * Freeze one armed timer: the pending fire is cancelled and its remaining wait remembered, the timer
   * stays listed. Returns false for an unknown timer or one that is already suspended.
   */
  suspendTimer(timerId: string): boolean {
    const stored = this.timers.get(timerId);
    if (!stored || stored.suspended) {
      return false;
    }
    this.suspendStored(stored, Date.now());
    return true;
  }

  /** Re-arm one suspended timer with its remaining wait. Returns false for an unknown or not suspended timer. */
  resumeTimer(timerId: string): boolean {
    const stored = this.timers.get(timerId);
    if (!stored || !stored.suspended) {
      return false;
    }
    this.resumeStored(stored);
    return true;
  }

  private suspendStored(stored: StoredTimer, now: number): void {
    clearTimeout(stored.handle);
    stored.handle = undefined;
    const remainingMs = Math.max(0, Date.parse(stored.info.nextFireAt) - now);
    const at = new Date(now).toISOString();
    stored.suspended = { at, remainingMs };
    stored.info.suspendedAt = at;
  }

  private resumeStored(stored: StoredTimer): void {
    const remainingMs = stored.suspended?.remainingMs ?? 0;
    stored.suspended = undefined;
    delete stored.info.suspendedAt;
    if (isOnce(stored)) {
      this.armOnce(stored);
    } else {
      this.armFire(stored, remainingMs);
    }
  }

  /**
   * Freeze every armed timer of a session: the pending fire is cancelled and
   * its remaining wait remembered. Backoff state is untouched. Idempotent.
   */
  suspendTimersBySession(sessionId: string): number {
    let count = 0;
    const now = Date.now();
    for (const stored of this.timers.values()) {
      if (stored.info.sessionId !== sessionId || stored.suspended) {
        continue;
      }
      this.suspendStored(stored, now);
      count += 1;
    }
    if (count > 0) {
      logger.info({ sessionId, count }, 'Suspended timers for session');
    }
    return count;
  }

  /**
   * Re-arm every suspended timer of a session with its remaining wait,
   * continuing the same chain (same step). Idempotent.
   */
  resumeTimersBySession(sessionId: string): number {
    let count = 0;
    for (const stored of this.timers.values()) {
      if (stored.info.sessionId !== sessionId || !stored.suspended) {
        continue;
      }
      this.resumeStored(stored);
      count += 1;
    }
    if (count > 0) {
      logger.info({ sessionId, count }, 'Resumed timers for session');
    }
    return count;
  }

  /** Whether the timer was deleted: it is not in memory, and not because {@link disposeAll} dropped it. */
  isDeleted(timerId: string): boolean {
    return !this.timers.has(timerId) && !this.disposedIds.has(timerId);
  }

  disposeAll(): void {
    for (const [id, stored] of this.timers) {
      clearTimeout(stored.handle);
      this.disposedIds.add(id);
    }
    const count = this.timers.size;
    this.timers.clear();
    logger.info({ count }, 'All timers disposed');
  }

  async restoreTimers(options: { isSessionLive: (sessionId: string) => boolean }): Promise<number> {
    if (!this.repository) {
      return 0;
    }

    let records;
    try {
      records = await this.repository.findAll();
    } catch (err) {
      logger.warn({ err }, 'Failed to load persisted timers, starting fresh');
      return 0;
    }

    let restored = 0;
    const dueOnceTimers: StoredOnceTimer[] = [];
    for (const record of records) {
      const live = options.isSessionLive(record.sessionId);

      if (record.kind === 'once') {
        const info: OnceTimerInfo = {
          kind: 'once',
          id: record.id,
          sessionId: record.sessionId,
          workerId: record.workerId,
          action: record.action,
          createdAt: record.createdAt,
          fireCount: 0,
          fireAt: record.fireAt,
          nextFireAt: record.fireAt,
        };
        const stored: StoredOnceTimer = { info, handle: undefined };
        this.timers.set(record.id, stored);
        if (!live) {
          const at = new Date().toISOString();
          stored.suspended = { at, remainingMs: 0 };
          info.suspendedAt = at;
        } else if (Date.parse(record.fireAt) <= Date.now()) {
          dueOnceTimers.push(stored);
        } else {
          this.armOnce(stored);
        }
        restored += 1;
        continue;
      }

      const info: IntervalTimerInfo = {
        kind: 'interval',
        id: record.id,
        sessionId: record.sessionId,
        workerId: record.workerId,
        intervalSeconds: record.intervalSeconds,
        action: record.action,
        createdAt: record.createdAt,
        fireCount: 0,
        backoffFactor: record.backoffFactor,
        maxIntervalSeconds: record.maxIntervalSeconds,
        currentIntervalSeconds: record.intervalSeconds,
        nextFireAt: '',
      };

      if (live) {
        this.timers.set(record.id, this.startChain(info));
      } else {
        const now = Date.now();
        const remainingMs = record.intervalSeconds * 1000;
        const at = new Date(now).toISOString();
        info.nextFireAt = new Date(now + remainingMs).toISOString();
        info.suspendedAt = at;
        this.timers.set(record.id, {
          info,
          step: 0,
          handle: undefined,
          suspended: { at, remainingMs },
        });
      }
      restored += 1;
    }

    // A one-shot whose time passed while the server was down fires once, now that every timer is back
    // in place; reported as late whatever the margin, because the miss was the restart.
    for (const stored of dueOnceTimers) {
      this.fireOnce(stored, true);
    }

    if (restored > 0) {
      logger.info({ count: restored }, 'Restored persisted timers');
    }

    return restored;
  }

  /**
   * Start (or restart) the self-rescheduling wait chain for a timer at step 0.
   * Each fire advances the step, computes the NEXT wait, records it on the info
   * and only then calls `onTick`, so the tick payload already describes the
   * next wake-up.
   */
  private startChain(info: IntervalTimerInfo): StoredIntervalTimer {
    const stored: StoredIntervalTimer = { info, step: 0, handle: undefined };
    info.currentIntervalSeconds = info.intervalSeconds;
    this.scheduleNext(stored);
    return stored;
  }

  private scheduleNext(stored: StoredIntervalTimer): void {
    this.armFire(stored, stored.info.currentIntervalSeconds * 1000);
  }

  /** Arm the pending fire of a chain to run after `delayMs`. */
  private armFire(stored: StoredIntervalTimer, delayMs: number): void {
    const { info } = stored;
    info.nextFireAt = new Date(Date.now() + delayMs).toISOString();
    stored.handle = setTimeout(() => {
      stored.step += 1;
      info.lastFiredAt = new Date().toISOString();
      info.fireCount += 1;
      info.currentIntervalSeconds = computeEffectiveIntervalSeconds(
        info.intervalSeconds,
        info.backoffFactor,
        info.maxIntervalSeconds,
        stored.step,
      );
      this.scheduleNext(stored);
      logger.debug({ timerId: info.id, fireCount: info.fireCount }, 'Timer fired');
      this.onTick({ ...info }, { late: false })?.then(
        (outcome) => this.settleInterval(info, outcome),
        (err) => {
          logger.warn({ timerId: info.id, err }, 'Interval timer tick rejected');
        },
      );
    }, delayMs);
  }

  /** Remove an interval timer whose target was removed or may not receive notifications, so it is never tried again. */
  private settleInterval(info: IntervalTimerInfo, outcome: OnceDeliveryOutcome): void {
    let message: string;
    switch (outcome) {
      case 'delivered':
      case 'retry':
      case 'gone':
        return;
      case 'unsupported':
        message = 'Interval timer dropped: its worker cannot receive notifications';
        break;
      case 'worker-removed':
        message = 'Interval timer dropped: its worker no longer exists in the session';
        break;
      default:
        outcome satisfies never;
        return;
    }
    // A delete or disposeAll during the attempt wins; a suspend or a reset keeps the target, so the
    // timer still goes.
    if (!this.timers.has(info.id)) {
      return;
    }
    logger.warn({ timerId: info.id, sessionId: info.sessionId, workerId: info.workerId }, message);
    this.deleteTimer(info.id);
  }

  /**
   * Arm a one-shot toward its `fireAt`: wait min(remaining, 24 h), and on each wake compare the wall
   * clock with `fireAt` -- re-arm if it is not yet due, fire if it is. The wait is recomputed from
   * `fireAt` every time, so neither a pause nor a restart moves the fire time. An overdue one-shot
   * (resumed after its time) is armed with a zero wait, so it fires after the caller's current work.
   */
  private armOnce(stored: StoredOnceTimer): void {
    if (stored.inFlight) {
      return;
    }
    const { info } = stored;
    const waitMs = Math.min(Math.max(0, Date.parse(info.fireAt) - Date.now()), MAX_ARM_MS);
    stored.handle = setTimeout(() => {
      const overdueMs = Date.now() - Date.parse(info.fireAt);
      if (overdueMs < 0) {
        this.armOnce(stored);
        return;
      }
      this.fireOnce(stored, overdueMs >= LATE_THRESHOLD_MS);
    }, waitMs);
  }

  /**
   * One delivery attempt of a one-shot. The timer stays in memory and in the table while `onTick` runs and
   * is removed only once the outcome says it was delivered (or can never be: 'gone', 'worker-removed', 'unsupported'). 'retry' keeps it and
   * arms the next attempt `ONCE_RETRY_MS` later, without a cap. Every failure other than
   * those two maps to 'retry': the notice could not be recorded (`deferral-failed`, or the delivery call threw),
   * or it was refused while nothing is recorded (the session was being deleted when it fired). A worker that
   * refuses the notice (its PTY ended while its session stayed live, say) is not a reason to keep the timer,
   * because the notification outbox has recorded the notice and retries it. While an attempt is in flight the
   * timer is not armed or attempted again.
   */
  private fireOnce(stored: StoredOnceTimer, late: boolean): void {
    if (stored.inFlight) {
      return;
    }
    const { info } = stored;
    clearTimeout(stored.handle);
    stored.handle = undefined;
    stored.inFlight = true;
    logger.debug({ timerId: info.id, late }, 'One-shot timer fired');

    let result: ReturnType<TimerTick>;
    try {
      // The tick reports the firing (fireCount 1); the stored, listed timer stays unfired until its
      // notice is recorded, which removes it.
      result = this.onTick({ ...info, lastFiredAt: new Date().toISOString(), fireCount: 1 }, { late });
    } catch (err) {
      logger.warn({ timerId: info.id, err }, 'One-shot timer tick threw, will retry');
      this.settleOnce(stored, 'retry');
      return;
    }
    if (result === undefined) {
      this.settleOnce(stored, 'delivered');
      return;
    }
    result.then(
      (outcome) => this.settleOnce(stored, outcome),
      (err) => {
        logger.warn({ timerId: info.id, err }, 'One-shot timer tick rejected, will retry');
        this.settleOnce(stored, 'retry');
      },
    );
  }

  private settleOnce(stored: StoredOnceTimer, outcome: OnceDeliveryOutcome): void {
    stored.inFlight = false;
    const { info } = stored;
    // A delete_timer, session deletion or disposeAll during the attempt wins: the result is ignored.
    if (this.timers.get(info.id) !== stored) {
      return;
    }
    switch (outcome) {
      case 'retry':
        // A timer paused during the attempt stays suspended; resume recomputes its wait from fireAt.
        if (!stored.suspended) {
          stored.handle = setTimeout(() => this.attemptOnce(stored), ONCE_RETRY_MS);
        }
        return;
      case 'delivered':
        break;
      case 'gone':
      case 'worker-removed':
      case 'unsupported':
        logger.warn(
          { timerId: info.id, sessionId: info.sessionId, workerId: info.workerId },
          'One-shot timer dropped: its worker is missing or cannot receive notifications',
        );
        break;
      default:
        outcome satisfies never;
    }
    this.timers.delete(info.id);
    if (this.repository) {
      this.repository.delete(info.id).catch((err) => {
        logger.warn({ timerId: info.id, err }, 'Failed to delete persisted one-shot timer');
      });
    }
  }

  /** A later attempt, after a retry wait: late by the same 60 s rule, from the wall clock now. */
  private attemptOnce(stored: StoredOnceTimer): void {
    const overdueMs = Date.now() - Date.parse(stored.info.fireAt);
    if (overdueMs < 0) {
      // The wall clock moved back during the retry wait: wait out the rest of the time like any arming.
      this.armOnce(stored);
      return;
    }
    this.fireOnce(stored, overdueMs >= LATE_THRESHOLD_MS);
  }
}
