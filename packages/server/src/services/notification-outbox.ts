/**
 * The notification outbox: the live path of the delivery seam records a notification in
 * `deferred_worker_notifications` BEFORE delivering it, deletes the row once the worker took it, and
 * keeps retrying a refusal itself. See docs/design/session-pause-resume.md, "Notification outbox".
 *
 * Per worker, everything runs through one serial chain, so rows leave the table oldest first and a
 * refused head blocks what is behind it. Retry state (timers, backoff) is in memory only: the rows are
 * the durable part, and a restart starts from the rows.
 *
 * Retry lifetime: a timer exists only while a worker has a refused row. It is cleared when the worker
 * or the session is deleted, when the session pauses (the drain is refused and the state dropped), and
 * on server shutdown ({@link NotificationOutbox.dispose}).
 */
import { randomUUID } from 'node:crypto';
import type { PtyNotificationParams } from '../lib/pty-notification.js';
import { createLogger } from '../lib/logger.js';
import type {
  DeferredWorkerNotificationRecord,
  DeferredWorkerNotificationRepository,
  NewDeferredWorkerNotification,
} from '../repositories/deferred-worker-notification-repository.js';
import type { WorkerNotificationResult } from './session-manager.js';
import type { WrittenNoticeOutcome } from './worker-types.js';
import {
  MAX_DEFERRED_NOTIFICATIONS_PER_SESSION,
  NOTIFICATION_IDLE_GATE_DEFAULTS,
  NOTIFICATION_RETRY_DEFAULTS,
} from './pause-disposition.js';

const logger = createLogger('notification-outbox');

/** A notification that waited at least this long is delivered with `late=true`. */
export const LATE_AFTER_MS = 60_000;

/** A row written this many times to an embedded worker whose process exited unasked without taking it is given up. */
export const MAX_NOT_TAKEN = 3;

export interface NotificationRetryOptions {
  ptyMs: number;
  /** Offsets from the first refusal at which an embedded worker is attempted again. */
  embeddedOffsetsMs: readonly number[];
}

export type OutboxWorkerKind = 'pty' | 'embedded';

export interface NotificationIdleGateOptions {
  maxWaitMs: number;
  quietMs: number;
  answerQuietMs: number;
}

/** Whether a notice may be typed into an agent terminal now. */
export type TypingGate = 'go' | 'busy' | 'asking' | 'human-typing';

export interface OutboxAttemptOptions {
  replyToSessionId?: string;
  sourceId?: string;
  onSubmitted?: () => void;
  /** The recorded row being delivered, for the log. */
  rowId?: string;
  /** Given when text was typed and its Enter is still to come; resolves with whether it was written. */
  onEnterPending?: (written: Promise<boolean>) => void;
  /** A busy embedded worker refuses the attempt instead of queueing a copy in memory: the row is the queue. */
  whenBusy?: 'refuse';
  /** Given when the notice was written to an embedded worker; resolves with what became of it. */
  onTakenPending?: (taken: Promise<WrittenNoticeOutcome>) => void;
}

export interface NotificationOutboxDeps {
  repository: DeferredWorkerNotificationRepository;
  /** One delivery attempt straight to the worker. Never records anything. */
  attempt: (
    sessionId: string,
    workerId: string,
    params: PtyNotificationParams,
    opts: OutboxAttemptOptions,
  ) => Promise<WorkerNotificationResult>;
  /** False while the session is not live in memory, pausing, deleting, resuming, or the worker is held. */
  canDrain: (sessionId: string, workerId: string) => boolean;
  workerKind: (sessionId: string, workerId: string) => OutboxWorkerKind | null;
  isPtyAttached: (sessionId: string, workerId: string) => boolean;
  /** Asked about a PTY worker whose terminal is attached. */
  typingGate: (sessionId: string, workerId: string) => TypingGate;
  /** When the worker's terminal last printed or a person last wrote to it; null when neither happened. */
  lastActivityAt: (sessionId: string, workerId: string) => number | null;
  /** When the worker last left `asking`; null when it never did. */
  lastLeftAskingAt: (sessionId: string, workerId: string) => number | null;
  /** Until when a person who answered a prompt is waited for; null when no answer started that window. */
  answerQuietUntil: (sessionId: string, workerId: string) => number | null;
  /** The row's owner of a never-evicted sender (see the repository's `insert`). */
  neverEvictFrom?: string;
  retry?: NotificationRetryOptions;
  idleGate?: NotificationIdleGateOptions;
  /** How long after a notice's Enter nothing more is typed: a text written sooner joins its turn. */
  submitSettleMs: number;
}

export interface OutboxSubmit {
  sessionId: string;
  workerId: string;
  params: PtyNotificationParams;
  replyToSessionId?: string;
  sourceId?: string;
  /** Replace this worker's waiting rows with the same `sourceId` instead of adding another. */
  replaceSourceId?: boolean;
  /** Called when the Enter of THIS notification's delivery was written. */
  onSubmitted?: () => void;
}

/** A notice to record without delivering it now. */
export type OutboxRecord = Omit<OutboxSubmit, 'replaceSourceId'> & {
  /** When the notice was queued, if that was before now. */
  queuedAt?: string;
};

/** The row every deferral writes, whether the session is paused or the worker is refusing. */
export function newDeferredRow(
  sessionId: string,
  workerId: string,
  params: PtyNotificationParams,
  opts: { replyToSessionId?: string; sourceId?: string; queuedAt?: string },
): NewDeferredWorkerNotification {
  return {
    id: randomUUID(),
    sessionId,
    workerId,
    kind: params.kind,
    sourceId: opts.sourceId ?? null,
    paramsJson: JSON.stringify(params),
    replyToSessionId: opts.replyToSessionId ?? null,
    // A queued notification keeps the time it was queued.
    createdAt: opts.queuedAt ?? new Date().toISOString(),
  };
}

type DrainOutcome =
  | { status: 'done'; own: 'delivered' | 'waiting' }
  | { status: 'refused'; own: 'delivered' | 'waiting' }
  | { status: 'gone'; own: 'gone'; result: Extract<WorkerNotificationResult, { ok: false }> }
  | { status: 'held'; own: 'delivered' | 'waiting' };

/**
 * A row this outbox recorded in this server run. `accepted` is set the moment the worker took the notice
 * (for a typed notice, when its Enter was written; for a notice written to an embedded worker, when its
 * process took it), before the row's deletion is awaited: if that deletion fails, only the deletion is retried and the notice
 * is never sent again in this run. The entry (and with it the flag, the count and the callback) ends with the row's
 * deletion, `clearWorker`, `clearSession`, `dispose`, when the table no longer holds the row, or when the
 * row is given up after {@link MAX_NOT_TAKEN} writes to processes that exited unasked without taking it
 * (the row then stays in the table).
 */
interface OwnedRow {
  sessionId: string;
  workerId: string;
  /** Called when the Enter of this row's delivery was written, whichever drain delivers it. */
  onSubmitted?: () => void;
  accepted?: true;
  /** Set once the notice was written to an embedded worker whose process did not take it. */
  writtenNotTaken?: true;
  /** How often such a process exited without a stop being requested. */
  exits?: number;
}

interface RetryState {
  sessionId: string;
  workerId: string;
  firstRefusalAt: number;
  timedAttempts: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Nothing more is typed or written into the worker while its hold stands: a terminal's until the typed
 * notice's Enter is settled, an embedded worker's until its process took the written notice or exited.
 * Nobody waits on it: a drain that meets it returns, and the end of the hold starts the next one.
 * `release` ends the hold and its timer without starting one.
 */
interface TypingHold {
  sessionId: string;
  workerId: string;
  release: () => void;
  /** Set by `release`. */
  released?: true;
  /** The terminal's settle time. */
  timer?: ReturnType<typeof setTimeout>;
  /** The row the typed or written notice came from. */
  rowId: string;
  /** Set once its Enter was given up: the row is still the head of the worker's queue. */
  enterNotWritten?: true;
  /** Set when a submit, kick or retry found this hold: it is drained again when the hold ends. */
  drainRequested?: true;
}

const keyOf = (sessionId: string, workerId: string): string => `${sessionId}\u0000${workerId}`;

export class NotificationOutbox {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly retries = new Map<string, RetryState>();
  /**
   * The rows this outbox recorded, by id. Only these are drained: other rows of the table belong to someone
   * else (a conversion hold that stores what it keeps back, the resume digest), and typing them early would
   * defeat that owner. The resume flush likewise leaves the owned rows out of the digest. After a restart
   * nothing is owned, and what is left is delivered by the resume digest.
   */
  private readonly owned = new Map<string, OwnedRow>();
  /** Per worker, the wait after the last typed or written notice (see {@link TypingHold}). */
  private readonly typingHolds = new Map<string, TypingHold>();
  private readonly retry: NotificationRetryOptions;
  private readonly idleGate: NotificationIdleGateOptions;
  private disposed = false;

  constructor(private readonly deps: NotificationOutboxDeps) {
    this.retry = deps.retry ?? NOTIFICATION_RETRY_DEFAULTS;
    this.idleGate = deps.idleGate ?? NOTIFICATION_IDLE_GATE_DEFAULTS;
  }

  /**
   * Record, then deliver. `{ ok: true }` means this notification reached the worker; `queued` means
   * it is recorded and will be retried; a failure is returned only when it cannot be recorded
   * (`deferral-failed`) or the worker is gone (`not-found` / `unsupported-worker`).
   */
  submit(entry: OutboxSubmit): Promise<WorkerNotificationResult> {
    return this.serial(keyOf(entry.sessionId, entry.workerId), async () => {
      const row = newDeferredRow(entry.sessionId, entry.workerId, entry.params, {
        replyToSessionId: entry.replyToSessionId,
        sourceId: entry.sourceId,
      });
      // Claimed before the insert: the resume flush can list the row as soon as it is committed, and
      // must already see it as this outbox's. Nothing drains it earlier: this worker's chain is ours.
      this.owned.set(row.id, { sessionId: row.sessionId, workerId: row.workerId, onSubmitted: entry.onSubmitted });
      try {
        // The older tick of this source goes only after the new one is recorded: a failed insert keeps it.
        const stale =
          entry.replaceSourceId && entry.sourceId
            ? (await this.deps.repository.listBySession(entry.sessionId))
                .filter((r) => r.workerId === entry.workerId && r.sourceId === entry.sourceId)
                .map((r) => r.id)
            : [];
        await this.deps.repository.insert(row, MAX_DEFERRED_NOTIFICATIONS_PER_SESSION, this.deps.neverEvictFrom);
        if (stale.length > 0) {
          try {
            await this.deps.repository.deleteByIds(stale);
            for (const id of stale) this.owned.delete(id);
          } catch (err) {
            // The new tick is recorded; the older one stays and is delivered too (at-least-once).
            logger.warn({ sessionId: entry.sessionId, workerId: entry.workerId, count: stale.length, err }, 'Could not remove the replaced waiting tick');
          }
        }
      } catch (err) {
        this.owned.delete(row.id);
        logger.error(
          { sessionId: entry.sessionId, workerId: entry.workerId, kind: entry.params.kind, err },
          'Failed to record a notification',
        );
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to store the notification',
          reason: 'deferral-failed',
        } satisfies WorkerNotificationResult;
      }
      if (!this.deps.canDrain(entry.sessionId, entry.workerId)) return { ok: true, queued: true } as const;

      let outcome: DrainOutcome;
      try {
        outcome = await this.drain(entry.sessionId, entry.workerId, { id: row.id });
      } catch (err) {
        // The notice is recorded: whatever went wrong while delivering it is not a failure to record it.
        logger.warn({ sessionId: entry.sessionId, workerId: entry.workerId, err }, 'Notification outbox drain failed after recording');
        this.armRetryAfterFailure(entry.sessionId, entry.workerId);
        return { ok: true, queued: true } as const;
      }
      if (outcome.own === 'delivered') return { ok: true } as const;
      if (outcome.own === 'gone') return outcome.status === 'gone' ? outcome.result : { ok: true, queued: true };
      return { ok: true, queued: true } as const;
    });
  }

  /**
   * Record without delivering, and without waiting on the worker's chain: a delivery in flight to the
   * worker does not delay the caller. The row is owned only if `stillOwned` says so once the insert is
   * done; nothing is delivered until the caller's next {@link kick} (or another signal). Ownership comes
   * after the insert, because a drain drops an owned row that the table does not hold yet.
   */
  async recordWaiting(
    entry: OutboxRecord,
    stillOwned: () => boolean,
  ): Promise<{ ok: true } | Extract<WorkerNotificationResult, { ok: false }>> {
    const row = newDeferredRow(entry.sessionId, entry.workerId, entry.params, {
      replyToSessionId: entry.replyToSessionId,
      sourceId: entry.sourceId,
      queuedAt: entry.queuedAt,
    });
    try {
      await this.deps.repository.insert(row, MAX_DEFERRED_NOTIFICATIONS_PER_SESSION, this.deps.neverEvictFrom);
    } catch (err) {
      logger.error(
        { sessionId: entry.sessionId, workerId: entry.workerId, kind: entry.params.kind, err },
        'Failed to record a notification',
      );
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to store the notification',
        reason: 'deferral-failed',
      };
    }
    if (!this.disposed && stillOwned()) {
      this.owned.set(row.id, { sessionId: row.sessionId, workerId: row.workerId, onSubmitted: entry.onSubmitted });
    }
    return { ok: true };
  }

  /**
   * Whether this outbox recorded the row in this server run and still answers for delivering it. The
   * resume flush leaves such rows alone, so a notice has exactly one deliverer.
   */
  owns(rowId: string): boolean {
    return this.owned.has(rowId);
  }

  /** Something that may have made the worker deliverable happened (it attached, it became ready). */
  kick(sessionId: string, workerId: string): void {
    if (this.disposed) return;
    this.clearState(keyOf(sessionId, workerId));
    void this.serial(keyOf(sessionId, workerId), () => this.drain(sessionId, workerId)).catch((err: unknown) => {
      logger.warn({ sessionId, workerId, err }, 'Notification outbox drain failed');
      this.armRetryAfterFailure(sessionId, workerId);
    });
  }

  /** {@link kick}, only when this outbox holds something for the worker: for signals that arrive often. */
  kickIfWaiting(sessionId: string, workerId: string): void {
    if (this.ownsRowOf(sessionId, workerId)) this.kick(sessionId, workerId);
  }

  private ownsRowOf(sessionId: string, workerId: string): boolean {
    for (const owner of this.owned.values()) {
      if (owner.sessionId === sessionId && owner.workerId === workerId) return true;
    }
    return false;
  }

  kickSession(sessionId: string, workerIds: readonly string[]): void {
    for (const workerId of workerIds) this.kick(sessionId, workerId);
  }

  clearWorker(sessionId: string, workerId: string): void {
    this.clearState(keyOf(sessionId, workerId));
    this.typingHolds.get(keyOf(sessionId, workerId))?.release();
    for (const [id, owner] of [...this.owned]) {
      if (owner.sessionId === sessionId && owner.workerId === workerId) this.owned.delete(id);
    }
  }

  /**
   * A pause freezes the timers and nothing else: if the pause fails the session stays live and what it
   * recorded must still be delivered, so ownership is kept until the session is gone.
   */
  clearTimers(sessionId: string): void {
    for (const [key, state] of [...this.retries]) {
      if (state.sessionId === sessionId) this.clearState(key);
    }
  }

  clearSession(sessionId: string): void {
    this.clearTimers(sessionId);
    for (const hold of [...this.typingHolds.values()]) {
      if (hold.sessionId === sessionId) hold.release();
    }
    for (const [id, owner] of [...this.owned]) {
      if (owner.sessionId === sessionId) this.owned.delete(id);
    }
  }

  /** Server shutdown: no timer may outlive it. */
  dispose(): void {
    this.disposed = true;
    for (const key of [...this.retries.keys()]) this.clearState(key);
    for (const hold of [...this.typingHolds.values()]) hold.release();
    this.owned.clear();
  }

  /** Test seam: how many workers currently have retry state. */
  pendingRetryCount(): number {
    return this.retries.size;
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }

  /**
   * When to ask the gate again: when the terminal will have been quiet long enough and the wait after an
   * answered prompt is over. Output or input that
   * arrived meanwhile moves that time, and the drain at it arms the next one. A typing window can outlast the
   * quiet time; nothing reports its end, so it is asked about again one quiet time later.
   */
  private nextGateCheckAt(sessionId: string, workerId: string, gate: 'busy' | 'human-typing'): number {
    const lastActivityAt = this.deps.lastActivityAt(sessionId, workerId);
    const quietAt = Math.max(
      (lastActivityAt ?? Date.now()) + this.idleGate.quietMs,
      this.deps.answerQuietUntil(sessionId, workerId) ?? 0,
    );
    return gate === 'human-typing' ? Math.max(quietAt, Date.now() + this.idleGate.quietMs) : quietAt;
  }

  /** The one way a hold starts and ends. */
  private openHold(sessionId: string, workerId: string, rowId: string): TypingHold {
    const key = keyOf(sessionId, workerId);
    const hold: TypingHold = {
      sessionId,
      workerId,
      rowId,
      release: () => {
        hold.released = true;
        clearTimeout(hold.timer);
        if (this.typingHolds.get(key) === hold) this.typingHolds.delete(key);
      },
    };
    this.typingHolds.set(key, hold);
    return hold;
  }

  /**
   * Nothing more is typed into the worker until this notice's Enter was written or given up, then for the
   * settle time. A written Enter removes the row; otherwise the row stays and is delivered again.
   */
  private holdTyping(sessionId: string, workerId: string, rowId: string, enterWritten: Promise<boolean>): void {
    const hold = this.openHold(sessionId, workerId, rowId);
    void enterWritten.then(async (written) => {
      // Set before the settle timer is armed, so the end of the hold reads the outcome.
      if (!written) hold.enterNotWritten = true;
      // Released before the Enter was decided (the worker, session or server went away): no timer.
      if (!hold.released) {
        hold.timer = setTimeout(() => this.endHold(hold), this.deps.submitSettleMs);
        hold.timer.unref?.();
      }
      const owner = this.owned.get(rowId);
      if (!owner) return;
      if (!written) {
        this.armRetryAfterFailure(sessionId, workerId);
        return;
      }
      // Set before any await: a drain released meanwhile must not type it again.
      owner.accepted = true;
      await this.removeDelivered(sessionId, workerId, rowId);
    });
  }

  /**
   * Nothing more is written into the embedded worker until its process took this notice or exited. Taken
   * removes the row; otherwise the row stays and is delivered again. Exits nobody asked for count toward
   * giving it up.
   */
  private holdUntilTaken(
    sessionId: string,
    workerId: string,
    row: DeferredWorkerNotificationRecord,
    taken: Promise<WrittenNoticeOutcome>,
  ): void {
    const hold = this.openHold(sessionId, workerId, row.id);
    void taken.then(async (outcome) => {
      // Released already: the worker, session or server went away.
      if (hold.released) return;
      // Gone when a newer tick replaced the row, or the table no longer holds it.
      const owner = this.owned.get(row.id);
      if (outcome !== 'taken') {
        // No drain at once, also when one was asked for: it would start the process again right away.
        hold.release();
        if (owner) {
          owner.writtenNotTaken = true;
          if (outcome === 'exited') this.countExit(owner, row);
        }
        this.armRetryAfterFailure(sessionId, workerId);
        return;
      }
      if (owner) {
        // Set before any await: a drain meanwhile must not write it again.
        owner.accepted = true;
        if (!(await this.removeDelivered(sessionId, workerId, row.id))) {
          hold.release();
          return;
        }
      }
      this.endHold(hold);
    });
  }

  private countExit(owner: OwnedRow, row: DeferredWorkerNotificationRecord): void {
    owner.exits = (owner.exits ?? 0) + 1;
    if (owner.exits < MAX_NOT_TAKEN) return;
    const { sessionId, workerId } = owner;
    logger.error(
      { sessionId, workerId, rowId: row.id, kind: row.kind, count: owner.exits },
      'Giving up a notification the worker never took; it stays stored for the next resume digest',
    );
    this.owned.delete(row.id);
  }

  /**
   * The settle time has passed: go on with the rows that wait. A head whose Enter was not written stays
   * for its retry, so that it is not typed again and again, unless something asked for a drain meanwhile.
   */
  private endHold(hold: TypingHold): void {
    hold.release();
    const headWaits = hold.enterNotWritten && this.owned.has(hold.rowId);
    const others = [...this.owned].some(
      ([id, o]) => id !== hold.rowId && o.sessionId === hold.sessionId && o.workerId === hold.workerId,
    );
    if (hold.drainRequested || (!headWaits && others)) this.kick(hold.sessionId, hold.workerId);
  }

  /** Delete the row of a notice the worker took. False when only the deletion is left to be retried. */
  private async removeDelivered(sessionId: string, workerId: string, rowId: string): Promise<boolean> {
    try {
      await this.deps.repository.deleteByIds([rowId]);
    } catch (err) {
      logger.warn({ sessionId, workerId, rowId, err }, 'A delivered notification could not be deleted; the deletion is retried without sending it again');
      this.armRetry(sessionId, workerId);
      return false;
    }
    this.owned.delete(rowId);
    return true;
  }

  private clearState(key: string): void {
    const state = this.retries.get(key);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.retries.delete(key);
  }

  /** Deliver the worker's rows, oldest first, stopping at the first refusal. */
  private async drain(
    sessionId: string,
    workerId: string,
    own?: { id: string },
  ): Promise<DrainOutcome> {
    const key = keyOf(sessionId, workerId);
    if (!this.deps.canDrain(sessionId, workerId)) {
      this.clearState(key);
      return { status: 'held', own: 'waiting' };
    }
    const stored = (await this.deps.repository.listBySession(sessionId)).filter((r) => r.workerId === workerId);
    const rows = stored.filter((r) => this.owned.has(r.id));
    // A row the table no longer holds (evicted by the cap, removed by a flush) is no longer ours either.
    const present = new Set(stored.map((r) => r.id));
    for (const [id, owner] of [...this.owned]) {
      if (owner.sessionId === sessionId && owner.workerId === workerId && !present.has(id)) this.owned.delete(id);
    }
    let ownDelivered = false;
    /** The rows this drain typed or wrote and put a hold on. */
    const sent = new Set<string>();
    for (const row of rows) {
      // After shutdown no further attempt starts. One already in flight is not waited for: a notice that
      // was sent and not yet deleted is delivered again through the resume digest (at-least-once).
      if (this.disposed) return { status: 'held', own: 'waiting' };
      if (!this.deps.canDrain(sessionId, workerId)) {
        this.clearState(key);
        return { status: 'held', own: 'waiting' };
      }
      const hold = this.typingHolds.get(key);
      if (hold && !this.owned.get(row.id)?.accepted) {
        // Its own hold, met by the drain that sent the notice, asks for nothing.
        if (!sent.has(hold.rowId)) hold.drainRequested = true;
        this.clearState(key);
        return { status: 'held', own: ownDelivered ? 'delivered' : 'waiting' };
      }
      const owner = this.owned.get(row.id);
      if (!owner) continue;
      const isOwn = own !== undefined && own.id === row.id;
      if (!owner.accepted) {
        const params = this.paramsOf(row);
        if (params === null) {
          logger.warn({ sessionId, workerId, rowId: row.id, kind: row.kind }, 'Dropping a corrupt waiting notification');
          await this.deps.repository.deleteByIds([row.id]);
          this.owned.delete(row.id);
          continue;
        }
        // A PTY worker with no terminal costs nothing to wait for: no write, no warning.
        if (this.deps.workerKind(sessionId, workerId) === 'pty') {
          if (!this.deps.isPtyAttached(sessionId, workerId)) {
            this.armRetry(sessionId, workerId);
            return { status: 'refused', own: 'waiting' };
          }
          const gate = this.deps.typingGate(sessionId, workerId);
          // The bound counts waiting on a busy agent, not on a question.
          const boundAt =
            Math.max(Date.parse(row.createdAt), this.deps.lastLeftAskingAt(sessionId, workerId) ?? 0) +
            this.idleGate.maxWaitMs;
          if (gate === 'asking') {
            this.armRetry(sessionId, workerId);
            return { status: 'refused', own: 'waiting' };
          }
          if (gate !== 'go' && Date.now() < boundAt) {
            this.armRetry(sessionId, workerId, Math.min(this.nextGateCheckAt(sessionId, workerId, gate), boundAt));
            return { status: 'refused', own: 'waiting' };
          }
        }
        let holding = false;
        let result: WorkerNotificationResult;
        try {
          result = await this.deps.attempt(sessionId, workerId, this.withRedeliveredMark(owner, this.withLateMark(row, params)), {
            replyToSessionId: row.replyToSessionId ?? undefined,
            sourceId: row.sourceId ?? undefined,
            onSubmitted: owner.onSubmitted,
            rowId: row.id,
            whenBusy: 'refuse',
            onEnterPending: (written) => {
              holding = true;
              this.holdTyping(sessionId, workerId, row.id, written);
            },
            onTakenPending: (taken) => {
              holding = true;
              this.holdUntilTaken(sessionId, workerId, row, taken);
            },
          });
        } catch (err) {
          logger.warn({ sessionId, workerId, rowId: row.id, err }, 'A waiting notification attempt threw');
          result = { ok: false, error: err instanceof Error ? err.message : 'delivery failed', reason: 'pty-write-failed' };
        }
        if (!result.ok) {
          if (result.reason === 'not-found' || result.reason === 'unsupported-worker') {
            // No worker can ever take these: drop them all.
            await this.deps.repository.deleteByIds(rows.map((r) => r.id));
            for (const r of rows) this.owned.delete(r.id);
            this.clearState(key);
            logger.info(
              { sessionId, workerId, reason: result.reason, count: rows.length },
              'Dropped the waiting notifications of a worker that is gone',
            );
            return { status: 'gone', own: 'gone', result };
          }
          logger.info(
            { sessionId, workerId, rowId: row.id, kind: row.kind, reason: result.reason },
            'A notification was refused; it stays recorded and will be retried',
          );
          this.armRetry(sessionId, workerId);
          return { status: 'refused', own: 'waiting' };
        }
        if (holding) {
          // The notice is typed or written; the hold removes the row once the worker has it.
          sent.add(row.id);
          if (isOwn) ownDelivered = true;
          continue;
        }
        // The worker took it: from here only the row's deletion may be retried, never the delivery.
        owner.accepted = true;
      }
      if (!(await this.removeDelivered(sessionId, workerId, row.id))) {
        return { status: 'refused', own: isOwn ? 'delivered' : 'waiting' };
      }
      if (isOwn) ownDelivered = true;
    }
    this.clearState(key);
    return { status: 'done', own: ownDelivered ? 'delivered' : 'waiting' };
  }

  private paramsOf(row: DeferredWorkerNotificationRecord): PtyNotificationParams | null {
    try {
      const parsed = JSON.parse(row.paramsJson) as PtyNotificationParams;
      return parsed && typeof parsed === 'object' && typeof parsed.kind === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  /** A notification that waited a minute or more says so, and when it was queued. An existing `late` is kept. */
  private withLateMark(row: DeferredWorkerNotificationRecord, params: PtyNotificationParams): PtyNotificationParams {
    const waited = Date.now() - Date.parse(row.createdAt);
    const fields = params.fields as Record<string, string>;
    if (!(waited >= LATE_AFTER_MS) || 'late' in fields) return params;
    // `fields` is a per-kind typed record (the cast goes through unknown for that reason); `late` and `queuedAt` are the outbox's own additions to any kind.
    return { ...params, fields: { ...fields, late: 'true', queuedAt: row.createdAt } } as unknown as PtyNotificationParams;
  }

  /** A notice written before to a process that did not take it says so. An existing `redelivered` is kept. */
  private withRedeliveredMark(owner: OwnedRow, params: PtyNotificationParams): PtyNotificationParams {
    const fields = params.fields as Record<string, string>;
    if (!owner.writtenNotTaken || 'redelivered' in fields) return params;
    // The cast goes through unknown for the reason given in `withLateMark`.
    return { ...params, fields: { ...fields, redelivered: 'true' } } as unknown as PtyNotificationParams;
  }

  /**
   * A drain that threw (a failed read, say) must not end the retries; the usual bounds and gates apply.
   * With nothing owned for the worker (it was removed, say) there is nothing to retry.
   */
  private armRetryAfterFailure(sessionId: string, workerId: string): void {
    if (this.disposed || !this.deps.canDrain(sessionId, workerId) || !this.ownsRowOf(sessionId, workerId)) return;
    this.armRetry(sessionId, workerId);
  }

  /** `noLaterThan` (PTY workers) brings the timer forward to that time when it comes before the usual period. */
  private armRetry(sessionId: string, workerId: string, noLaterThan?: number): void {
    if (this.disposed) return;
    const key = keyOf(sessionId, workerId);
    let state = this.retries.get(key);
    if (!state) {
      state = { sessionId, workerId, firstRefusalAt: Date.now(), timedAttempts: 0, timer: null };
      this.retries.set(key, state);
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;

    const kind = this.deps.workerKind(sessionId, workerId);
    let delay: number;
    if (kind === 'embedded') {
      const offset = this.retry.embeddedOffsetsMs[state.timedAttempts];
      if (offset === undefined) return; // out of timed attempts: wait for a kick or a new arrival
      delay = Math.max(0, offset - (Date.now() - state.firstRefusalAt));
    } else {
      delay = this.retry.ptyMs;
      if (noLaterThan !== undefined) delay = Math.min(delay, Math.max(0, noLaterThan - Date.now()));
    }
    const armed = state;
    armed.timer = setTimeout(() => {
      armed.timer = null;
      this.onTimer(key, armed);
    }, delay);
    armed.timer.unref?.();
  }

  private onTimer(key: string, state: RetryState): void {
    if (this.retries.get(key) !== state || this.disposed) return;
    const { sessionId, workerId } = state;
    void this.serial(key, async () => {
      if (this.retries.get(key) !== state) return;
      if (!this.deps.canDrain(sessionId, workerId)) {
        this.clearState(key);
        return;
      }
      state.timedAttempts += 1;
      await this.drain(sessionId, workerId);
    }).catch((err: unknown) => {
      logger.warn({ sessionId, workerId, err }, 'Notification outbox retry failed');
      // A failed read must not end the retries. `armRetry` keeps the bounds: a PTY worker is checked again
      // after its usual period, an embedded worker follows its 1/5/30 minute schedule (this attempt
      // already used one of its slots, so the schedule still ends).
      if (this.retries.get(key) === state) this.armRetryAfterFailure(sessionId, workerId);
    });
  }
}
