/**
 * Keeps the sessions of the bootstrap config complete while the server runs. It starts a terminal agent
 * that ended unexpectedly again, within limits, and it holds the records and the queue that every repair
 * goes through; what is deleted is seen and made again by `managed-session-check.ts`. Everything it knows
 * is in memory. Spec: docs/design/bootstrap-config.md, "Keeping managed sessions running".
 *
 * It adds no rule about how an agent is started: activation decides the template, the conversation and
 * whether the initial prompt is attached. Its log lines are a contract (ids and the entry's key only).
 */
import { createLogger } from '../../lib/logger.js';
import { toDeliveryStatus } from '../../lib/notification-delivery-status.js';
import { ServerStoppingError, SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import type { AgentExit } from '../worker-manager.js';
import type { RestoreWorkerResult } from '../session-manager.js';
import type { UnexpectedAgentExit } from './agent-exit-relay.js';
import type { BootstrapSessionDeps, RestartNoticeCause } from './apply-sessions.js';

const defaultLogger = createLogger('bootstrap-keeper');

/** A person's input this long before an exit means the person ended the agent. */
const HUMAN_INPUT_WINDOW_MS = 30_000;
/** A shell's exit codes for a command that cannot run: not executable, and not found. */
const CANNOT_RUN_EXIT_CODES: ReadonlySet<number> = new Set([126, 127]);

export interface KeeperTiming {
  /** The wait before the first, second, ... start of a series; the last one repeats. */
  delaysMs: readonly number[];
  /** An ended terminal that had been up this long starts a new series. */
  stableUptimeMs: number;
  /** Starts in one series before the keeper gives up. */
  maxStarts: number;
}

/** Read when a keeper is constructed. Only tests and the smoke change it. */
export const KEEPER_TIMING_DEFAULTS: KeeperTiming = {
  delaysMs: [5_000, 30_000, 120_000],
  stableUptimeMs: 10 * 60_000,
  maxStarts: 3,
};

/** One session or child entry of the config, as the pass left it. */
export interface PassRecord {
  key: string;
  /** Absent when the pass ended without a session for the entry (a failed read, a deferred or failed entry). */
  sessionId?: string;
  onRestart?: string;
  /** Where the session's files are. Never logged. */
  folder?: string;
  /** A child the pass could not point at this session of its parent. */
  unlinkedParentSessionId?: string;
}

/** A record of an entry that has a session. */
export interface ManagedSessionRecord extends PassRecord {
  sessionId: string;
}

/** A record as the keeper holds it: it outlives its session. */
export interface KeptRecord extends PassRecord {
  /** The entry has no session: it was deleted, or the pass ended without one. */
  gone: boolean;
  /** A child whose parent link could not be pointed at the parent's new session. */
  parentLinkNotUpdated: boolean;
  /** Creating the deleted session again is given up for now. */
  sessionGaveUp: boolean;
}

/** Whether the keeper may start a worker's terminal right now. */
export type ManagedStartState =
  /** It has no terminal and nothing holds the session. */
  | 'startable'
  /** It has a terminal already. */
  | 'running'
  /** The session is loaded and has no such terminal agent worker. */
  | 'worker-gone'
  /** A pause, deletion, conversion, restart or another lifecycle operation holds it. */
  | 'not-now'
  /** The session is not in memory: paused, or gone. */
  | 'session-not-loaded';

/** Whether the server may add to a session right now. */
export type ManagedSessionState =
  | 'touchable'
  /** A pause, deletion or lifecycle operation holds it. */
  | 'not-now'
  /** The session is not in memory: paused, or gone. */
  | 'not-loaded';

/** Whether the server may replace a session's folder, and whether the session is in memory. */
export type ManagedFolderState = 'running' | 'stopped' | 'not-now';

/** Why git cannot add a worktree at its path again. */
export type WorktreeObstacle = 'branch-gone' | 'branch-in-use' | 'path-taken' | 'worktree-locked';

/** Why a lost folder is not created again. */
export type FolderRefusal =
  | WorktreeObstacle
  | 'paused-by-person'
  | 'repeated-loss'
  | 'add-failed'
  /** git cannot be asked, or the repository is not registered. */
  | 'cannot-check';

export type GiveUpReason = 'limit' | 'cannot-run' | 'agent-unresolved';

/** A state of an entry that a person is to be told about, reported once as it is entered. */
export type KeeperTrouble = { key: string } & (
  | { kind: 'agent-down'; sessionId: string; workerId: string; reason: Exclude<GiveUpReason, 'agent-unresolved'> }
  | { kind: 'worker-not-created'; sessionId: string; reason: Exclude<GiveUpReason, 'cannot-run'> }
  | { kind: 'session-not-created'; previousSessionId?: string }
  | { kind: 'session-still-missing'; previousSessionId?: string }
  | { kind: 'child-link'; sessionId: string; parentSessionId: string }
  | { kind: 'session-not-resumed'; sessionId: string }
  | { kind: 'startup-question'; sessionId: string; workerId: string }
  | { kind: 'folder-recreated'; sessionId: string; setUpFailed: boolean }
  | { kind: 'folder-not-recreated'; sessionId: string; reason: FolderRefusal; pausedByServer: boolean }
);

type TroubleListener = (trouble: KeeperTrouble) => void | Promise<void>;

/** The creations of deleted agent workers of one entry, apart from the series of ended terminals. */
export interface WorkerRecreation {
  /** Creations made in the series so far. */
  count: number;
  gaveUp: Extract<GiveUpReason, 'limit' | 'agent-unresolved'> | null;
}

export type ManagedEntryState =
  | { state: 'ok' }
  | { state: 'restoring' }
  | { state: 'gave-up'; reason: GiveUpReason };

export interface ManagedSessionKeeperDeps {
  sessions: {
    managedStartState(sessionId: string, workerId: string): ManagedStartState;
    restoreWorker(sessionId: string, workerId: string): Promise<RestoreWorkerResult>;
    /** Whether a session row exists in any state. */
    sessionExists(sessionId: string): Promise<boolean>;
  };
  notices: BootstrapSessionDeps['notices'];
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn' | 'debug'>;
}

/** The series of one worker. */
interface Series {
  /** Starts made in the series so far. */
  count: number;
  gaveUp: GiveUpReason | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The exit of the start that is waiting, queued or running. */
  due: AgentExit | undefined;
  /** The exit whose start a pause cancelled, until the session is resumed or the pause fails. */
  aside: AgentExit | undefined;
  /** A start is queued or running. */
  busy: boolean;
  /** The latest exit that arrived while `busy`. */
  pending: AgentExit | undefined;
  /** Moves on a cancel, so that a queued or running start knows it no longer counts. */
  generation: number;
}

interface Entry extends KeptRecord {
  workers: Map<string, Series>;
  recreation: WorkerRecreation;
  /** Sessions a failed creation left behind, and their exits (latest per worker), until one is taken. */
  leftover?: { sessionIds: ReadonlySet<string>; exits: Map<string, UnexpectedAgentExit> };
}

interface Target {
  entry: Entry;
  workerId: string;
  series: Series;
}

/** A record whose entry has a session now. */
export type HeldRecord = KeptRecord & { sessionId: string };

export function holdsSession(record: KeptRecord): record is HeldRecord {
  return !record.gone && record.sessionId !== undefined;
}

export class ManagedSessionKeeper {
  /** By entry key, in the pass's order: a parent before its children. */
  private readonly entries = new Map<string, Entry>();
  private readonly goneListeners: Array<(record: KeptRecord) => void> = [];
  /** While a session is being created: exits of sessions no record has yet, the latest per worker. */
  private held: Map<string, UnexpectedAgentExit> | null = null;
  private recreationQueued = false;
  private readonly timing: KeeperTiming;
  private readonly logger: NonNullable<ManagedSessionKeeperDeps['logger']>;
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  /** Sessions whose repair is queued or running. */
  private readonly repairing = new Set<string>();
  private readonly stopListeners: Array<() => void> = [];
  private troubleListener: TroubleListener | undefined;

  constructor(
    records: readonly PassRecord[],
    private readonly deps: ManagedSessionKeeperDeps,
    timing: Partial<KeeperTiming> = {},
  ) {
    for (const record of records) {
      this.entries.set(record.key, {
        ...record,
        gone: record.sessionId === undefined,
        parentLinkNotUpdated: record.unlinkedParentSessionId !== undefined,
        sessionGaveUp: false,
        workers: new Map(),
        recreation: { count: 0, gaveUp: null },
      });
    }
    this.timing = { ...KEEPER_TIMING_DEFAULTS, ...timing };
    this.logger = deps.logger ?? defaultLogger;
  }

  /** An unexpected exit of a terminal agent. A session with no record is not touched. */
  handleExit(event: UnexpectedAgentExit): void {
    const { sessionId, workerId, exit } = event;
    if (this.stopped) return;
    const entry = this.bySession(sessionId);
    if (entry === undefined) {
      this.held?.set(`${sessionId}/${workerId}`, event);
      for (const { leftover } of this.entries.values()) {
        if (leftover?.sessionIds.has(sessionId)) leftover.exits.set(`${sessionId}/${workerId}`, event);
      }
      return;
    }
    let series = entry.workers.get(workerId);
    if (series === undefined) {
      series = {
        count: 0,
        gaveUp: null,
        timer: undefined,
        due: undefined,
        aside: undefined,
        busy: false,
        pending: undefined,
        generation: 0,
      };
      entry.workers.set(workerId, series);
    }
    series.aside = undefined;
    if (series.busy) {
      series.pending = exit;
      return;
    }
    this.arrive({ entry, workerId, series }, exit);
  }

  /** A pause: no start that is waiting is made, and it is set aside. The count of a series is kept. */
  pauseSession(sessionId: string): void {
    for (const series of this.bySession(sessionId)?.workers.values() ?? []) {
      const waiting = series.timer !== undefined || series.busy;
      // Read before the cancel, which clears it: a second suspend keeps what the first one set aside.
      const kept = series.pending ?? (waiting ? series.due : undefined) ?? series.aside;
      // An exit still waiting behind a start has arrived all the same.
      if (series.pending !== undefined) this.startOverIfStable(series, series.pending);
      this.cancel(series);
      series.aside = kept;
    }
  }

  /**
   * The session was resumed, or a pause of it failed: judge each set-aside exit again, keeping the count
   * and a give-up. After a resume the worker has a terminal, which ends the series when the delay is over.
   */
  resumeSession(sessionId: string): void {
    const entry = this.bySession(sessionId);
    if (this.stopped || entry === undefined) return;
    for (const [workerId, series] of entry.workers) {
      const exit = series.aside;
      if (exit === undefined) continue;
      series.aside = undefined;
      this.apply({ entry, workerId, series }, exit);
    }
  }

  /**
   * The session was deleted: cancel what waits for it and forget the session. The record stays, marked
   * gone, until a session takes its place.
   */
  forgetSession(sessionId: string): void {
    const entry = this.bySession(sessionId);
    if (entry === undefined) return;
    for (const series of entry.workers.values()) this.cancel(series);
    entry.gone = true;
    this.logger.debug({ key: entry.key, sessionId }, 'Managed session is gone');
    for (const listener of this.goneListeners) listener(entry);
  }

  /** Set the one listener, and report the child links the start-up pass could not write. */
  onTrouble(listener: TroubleListener): void {
    this.troubleListener = listener;
    for (const record of this.records()) {
      const parentSessionId = record.unlinkedParentSessionId;
      if (parentSessionId === undefined || !holdsSession(record)) continue;
      this.report({ kind: 'child-link', key: record.key, sessionId: record.sessionId, parentSessionId });
    }
  }

  /** Hand a trouble to the listener. Whatever it does, nothing here changes. */
  report(trouble: KeeperTrouble): void {
    if (this.stopped) return;
    const failed = (error: unknown): void =>
      this.logger.warn(
        { key: trouble.key, kind: trouble.kind, errorName: error instanceof Error ? error.name : 'unknown' },
        'Telling about a managed session failed unexpectedly',
      );
    try {
      void Promise.resolve(this.troubleListener?.(trouble)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /** An agent has waited at a start-up question; nothing for a session no entry holds. */
  reportStartupQuestion(sessionId: string, workerId: string): void {
    const entry = this.bySession(sessionId);
    if (entry !== undefined) this.report({ kind: 'startup-question', key: entry.key, sessionId, workerId });
  }

  /** Call `listener` for each record that is marked gone. */
  onSessionGone(listener: (record: KeptRecord) => void): void {
    this.goneListeners.push(listener);
  }

  /**
   * The entry has a session again. What belonged to the old one is dropped, and an exit of the new one
   * that arrived before this call, during a creation or for a session a failed one left behind, is judged
   * now, with the values read when it ended.
   */
  takeSession(key: string, sessionId: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    for (const series of entry.workers.values()) this.cancel(series);
    entry.workers = new Map();
    entry.recreation = { count: 0, gaveUp: null };
    entry.sessionId = sessionId;
    entry.folder = undefined;
    entry.gone = false;
    entry.parentLinkNotUpdated = false;
    entry.sessionGaveUp = false;
    const waiting = new Map([...(entry.leftover?.exits ?? []), ...(this.held ?? [])]);
    entry.leftover = undefined;
    for (const [id, event] of waiting) {
      if (event.sessionId !== sessionId) continue;
      this.held?.delete(id);
      this.handleExit(event);
    }
  }

  /**
   * A creation of the entry failed and left these sessions behind: keep their exits, those held so far
   * and later ones, until the entry takes a session. To be called inside `holdingExits`.
   */
  leaveSessions(key: string, sessionIds: readonly string[]): void {
    const entry = this.entries.get(key);
    if (entry === undefined || this.stopped) return;
    const left = new Set(sessionIds);
    const exits = new Map([...(this.held ?? [])].filter(([, event]) => left.has(event.sessionId)));
    entry.leftover = { sessionIds: left, exits };
  }

  /** Run `create`, keeping the exits of sessions that have no record until it ends. */
  async holdingExits<T>(create: () => Promise<T>): Promise<T> {
    this.held = new Map();
    try {
      return await create();
    } finally {
      this.held = null;
    }
  }

  record(key: string): KeptRecord | undefined {
    return this.entries.get(key);
  }

  records(): KeptRecord[] {
    return [...this.entries.values()];
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** The limit and the window of a series, shared by both kinds of series. */
  get limits(): Pick<KeeperTiming, 'maxStarts' | 'stableUptimeMs'> {
    return this.timing;
  }

  recreationOf(sessionId: string): WorkerRecreation | undefined {
    return this.bySession(sessionId)?.recreation;
  }

  /** Drop the exit series of workers the session no longer has. */
  dropMissingWorkers(sessionId: string, present: ReadonlySet<string>): void {
    const workers = this.bySession(sessionId)?.workers;
    for (const [workerId, series] of workers ?? []) {
      if (present.has(workerId)) continue;
      this.cancel(series);
      workers?.delete(workerId);
    }
  }

  /**
   * Run one repair of a session in the queue. A session whose repair is already waiting or running is not
   * queued again. `current` turns false when the keeper stops or the session is gone.
   */
  enqueue(sessionId: string, task: (current: () => boolean) => Promise<void>): void {
    const entry = this.bySession(sessionId);
    if (this.stopped || entry === undefined || this.repairing.has(sessionId)) return;
    const current = (): boolean => !this.stopped && !entry.gone && entry.sessionId === sessionId;
    this.repairing.add(sessionId);
    this.queue = this.queue.then(async () => {
      try {
        if (current()) await task(current);
      } catch (error) {
        this.logger.warn(
          { key: entry.key, sessionId, errorName: error instanceof Error ? error.name : 'unknown' },
          'Repairing a managed session failed unexpectedly',
        );
      } finally {
        this.repairing.delete(sessionId);
      }
    });
  }

  /**
   * Run one pass over the records that are gone in the queue. A pass that has not begun yet covers a
   * second request.
   */
  enqueueRecreation(task: () => Promise<void>): void {
    if (this.stopped || this.recreationQueued) return;
    this.recreationQueued = true;
    this.queue = this.queue.then(async () => {
      this.recreationQueued = false;
      try {
        if (!this.stopped) await task();
      } catch (error) {
        this.logger.warn(
          { errorName: error instanceof Error ? error.name : 'unknown' },
          'Creating managed sessions again failed unexpectedly',
        );
      }
    });
  }

  /** Call `listener` when the keeper stops. */
  onStop(listener: () => void): void {
    this.stopListeners.push(listener);
  }

  /** No waiting start is made after this, and none begins. */
  stop(): void {
    this.stopped = true;
    for (const listener of this.stopListeners) listener();
    for (const entry of this.entries.values()) {
      for (const series of entry.workers.values()) this.cancel(series);
      entry.leftover = undefined;
    }
  }

  /** Whether an entry of the config holds the session. False for a deleted one. */
  isManagedSession(sessionId: string): boolean {
    return this.bySession(sessionId) !== undefined;
  }

  getEntryState(sessionId: string): ManagedEntryState | undefined {
    const entry = this.records().find((record) => record.sessionId === sessionId) as Entry | undefined;
    if (entry === undefined) return undefined;
    if (entry.gone) return entry.sessionGaveUp ? { state: 'gave-up', reason: 'limit' } : { state: 'restoring' };
    const workers = [...entry.workers.values()];
    const reason = entry.recreation.gaveUp ?? workers.find((series) => series.gaveUp !== null)?.gaveUp;
    if (reason) return { state: 'gave-up', reason };
    return this.repairing.has(sessionId) || workers.some((series) => series.timer !== undefined || series.busy)
      ? { state: 'restoring' }
      : { state: 'ok' };
  }

  /** @internal Exported for testing. Resolves when the queued starts have run. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** The record whose session this is; none for a session that is gone. */
  private bySession(sessionId: string): Entry | undefined {
    for (const entry of this.entries.values()) {
      if (!entry.gone && entry.sessionId === sessionId) return entry;
    }
    return undefined;
  }

  private cancel(series: Series): void {
    clearTimeout(series.timer);
    series.timer = undefined;
    series.busy = false;
    series.pending = undefined;
    series.aside = undefined;
    series.generation += 1;
  }

  /** What an exit does once, when it arrives, and not each time it is judged. */
  private startOverIfStable(series: Series, exit: AgentExit): void {
    if (exit.uptimeMs < this.timing.stableUptimeMs) return;
    series.count = 0;
    series.gaveUp = null;
  }

  private arrive(target: Target, exit: AgentExit): void {
    this.startOverIfStable(target.series, exit);
    this.apply(target, exit);
  }

  /** Decide what one exit means. A newer exit replaces a start that is still waiting. */
  private apply(target: Target, exit: AgentExit): void {
    const { series } = target;
    clearTimeout(series.timer);
    series.timer = undefined;
    if (exit.lastHumanInputAt !== null && exit.exitedAt - exit.lastHumanInputAt <= HUMAN_INPUT_WINDOW_MS) {
      this.logger.info(
        { event: 'agent_worker_relaunch_skipped', ...this.ids(target), exitCode: exit.exitCode, reason: 'recent-input' },
        'Agent worker is not started again: a person had just typed',
      );
      return;
    }
    if (series.gaveUp !== null) {
      this.logger.warn(
        { event: 'agent_worker_relaunch_still_given_up', ...this.ids(target), exitCode: exit.exitCode },
        'Agent worker exited and is not started again: the server has given up',
      );
      return;
    }
    if (CANNOT_RUN_EXIT_CODES.has(exit.exitCode)) return this.giveUp(target, 'cannot-run', 0, exit);
    if (series.count >= this.timing.maxStarts) return this.giveUp(target, 'limit', series.count, exit);
    this.schedule(target, exit);
  }

  private giveUp(
    target: Target,
    reason: Exclude<GiveUpReason, 'agent-unresolved'>,
    attempts: number,
    exit: AgentExit,
  ): void {
    const { entry, workerId } = target;
    // Told once per entry: another worker of it may be given up already.
    const alreadyDown = [...entry.workers.values()].some((series) => series.gaveUp !== null);
    target.series.gaveUp = reason;
    this.logger.warn(
      { event: 'agent_worker_relaunch_gave_up', ...this.ids(target), attempts, exitCode: exit.exitCode, reason },
      'Agent worker is not started again: the server gave up',
    );
    if (!alreadyDown && entry.sessionId !== undefined) {
      this.report({ kind: 'agent-down', key: entry.key, sessionId: entry.sessionId, workerId, reason });
    }
  }

  private schedule(target: Target, exit: AgentExit): void {
    const { series } = target;
    const { delaysMs } = this.timing;
    series.due = exit;
    series.timer = setTimeout(() => {
      series.timer = undefined;
      series.busy = true;
      const { generation } = series;
      this.queue = this.queue.then(() => this.attempt(target, exit, generation));
    }, delaysMs[Math.min(series.count, delaysMs.length - 1)]);
  }

  /** One turn of the queue. Never rejects. */
  private async attempt(target: Target, exit: AgentExit, generation: number): Promise<void> {
    const { series } = target;
    const current = (): boolean => !this.stopped && series.generation === generation;
    if (!current()) return;
    let again = false;
    try {
      // An exit that arrived while this waited is the newer fact.
      if (series.pending === undefined) again = await this.start(target, exit, current);
    } catch (error) {
      this.logger.warn(
        { ...this.ids(target), errorName: error instanceof Error ? error.name : 'unknown' },
        'Starting a managed agent worker failed unexpectedly',
      );
      again = true;
    }
    if (!current()) return;
    series.busy = false;
    const newer = series.pending;
    series.pending = undefined;
    if (newer !== undefined) this.arrive(target, newer);
    else if (again) this.schedule(target, exit);
  }

  /** Start the worker if it may be. True when it has to be tried again. */
  private async start(target: Target, exit: AgentExit, current: () => boolean): Promise<boolean> {
    const { entry, workerId, series } = target;
    const { sessionId } = entry;
    if (sessionId === undefined) return false;
    const state = this.deps.sessions.managedStartState(sessionId, workerId);
    switch (state) {
      case 'not-now':
        return true;
      case 'session-not-loaded': {
        // Not retried while the row is there: whatever loads the session again starts its workers itself.
        const exists = await this.deps.sessions.sessionExists(sessionId);
        if (!exists && current()) this.forgetSession(sessionId);
        return false;
      }
      case 'running':
      case 'worker-gone':
        series.count = 0;
        return false;
      case 'startable':
        break;
      default: {
        const _exhaustive: never = state;
        throw new Error(`Unhandled start state: ${String(_exhaustive)}`);
      }
    }

    let result: RestoreWorkerResult;
    try {
      result = await this.deps.sessions.restoreWorker(sessionId, workerId);
    } catch (error) {
      // Taken by a pause, a deletion or the server's shutdown since the check: not an attempt.
      if (
        error instanceof SessionPausingError ||
        error instanceof SessionDeletingError ||
        error instanceof ServerStoppingError
      ) {
        return true;
      }
      this.logger.warn(
        { ...this.ids(target), errorName: error instanceof Error ? error.name : 'unknown' },
        'Starting a managed agent worker failed',
      );
      return current() && this.countFailure(target, exit);
    }
    if (!current()) return false;
    if (!result.success) {
      if (result.errorCode === 'SESSION_DELETED' || result.errorCode === 'WORKER_NOT_FOUND') {
        series.count = 0;
        return false;
      }
      return this.countFailure(target, exit);
    }
    if (!result.wasRestored) {
      series.count = 0;
      return false;
    }
    series.count += 1;
    // The start is made: a pause during what follows has nothing to set aside.
    series.due = undefined;
    this.logger.info(
      { event: 'agent_worker_relaunched', ...this.ids(target), attempt: series.count, exitCode: exit.exitCode },
      'Agent worker started again',
    );
    await this.sendRestartNotice(sessionId, workerId, 'agent-relaunch', result.initialPromptAttached);
    return false;
  }

  /** A start that made no terminal gives no exit signal: true when the next one is to be scheduled. */
  private countFailure(target: Target, exit: AgentExit): boolean {
    const { series } = target;
    series.count += 1;
    if (series.count < this.timing.maxStarts) return true;
    this.giveUp(target, 'limit', series.count, exit);
    return false;
  }

  /** Hand the entry's restart prompt to a worker the keeper has just started. Never rejects. */
  async sendRestartNotice(
    sessionId: string,
    workerId: string,
    cause: Exclude<RestartNoticeCause, 'server-restart'>,
    initialPromptAttached: boolean,
  ): Promise<void> {
    const entry = this.bySession(sessionId);
    const prompt = entry?.onRestart;
    if (entry === undefined || prompt === undefined || prompt.trim() === '') return;
    const log = (outcome: 'sent' | 'queued' | 'skipped' | 'failed'): void => {
      const fields = { event: 'agent_worker_restart_notice', key: entry.key, sessionId, workerId, outcome };
      if (outcome === 'failed') this.logger.warn(fields, 'Restart instruction not handed over');
      else this.logger.info(fields, 'Restart instruction');
    };
    if (initialPromptAttached) return log('skipped');

    // A queued notice is typed later, possibly before the delivery call has returned.
    let queued = false;
    let typed = false;
    try {
      const delivered = await this.deps.notices.deliverRestartNotice(
        sessionId,
        workerId,
        entry.key,
        prompt,
        cause,
        () => {
          typed = true;
          if (queued) log('sent');
        },
      );
      const status = toDeliveryStatus(delivered);
      if (!status.ok) return log('failed');
      if (status.answer.delivery === 'delivered') return log('sent');
      queued = true;
      log('queued');
      if (typed) log('sent');
    } catch {
      log('failed');
    }
  }

  private ids({ entry, workerId }: Target): { key: string; sessionId: string | undefined; workerId: string } {
    return { key: entry.key, sessionId: entry.sessionId, workerId };
  }
}
