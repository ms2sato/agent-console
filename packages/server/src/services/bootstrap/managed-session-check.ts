/**
 * The session keeper's periodic check. A deleted worker or config timer sends no signal, so every record is
 * looked at on a period; what is seen missing is looked at once more a moment later, and repaired in the
 * keeper's queue only if it is still missing. The records, the queue and the series counts are the
 * keeper's. Spec: docs/design/bootstrap-config.md, "Keeping managed sessions running".
 *
 * It holds no rule of its own about what a timer needs: that is the pass's timer step, run dry to look.
 * Its log lines are a contract (ids and entry keys only).
 */
import { canReceiveNotifications } from '@agent-console/shared';
import type { CreateWorkerParams, Worker } from '@agent-console/shared';
import { createLogger } from '../../lib/logger.js';
import { ServerStoppingError, SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import { nullIfSuperseded } from '../worker-manager.js';
import {
  applyTimer,
  type BootstrapEntryPlan,
  type BootstrapLiveSession,
  type BootstrapSessionDeps,
  type TimerStepContext,
} from './apply-sessions.js';
import type { BootstrapTimerEntry } from './config.js';
import { holdsSession, type ManagedSessionKeeper, type HeldRecord, type ManagedSessionState, type WorkerRecreation } from './managed-session-keeper.js';

const defaultLogger = createLogger('bootstrap-keeper');

export interface CheckTiming {
  /** From one look to the next. */
  periodMs: number;
  /** From seeing something missing to looking at it again. */
  confirmMs: number;
}

/** Read when a check is constructed. Only tests and the smoke change it. */
export const CHECK_TIMING_DEFAULTS: CheckTiming = {
  periodMs: 60_000,
  confirmMs: 5_000,
};

export interface ManagedSessionCheckDeps {
  keeper: Pick<
    ManagedSessionKeeper,
    | 'records'
    | 'limits'
    | 'recreationOf'
    | 'dropMissingWorkers'
    | 'enqueue'
    | 'sendRestartNotice'
    | 'forgetSession'
    | 'report'
  >;
  /** The config's entries by key. */
  entries: ReadonlyMap<string, BootstrapEntryPlan>;
  /** The session pass's ports. */
  ports: Pick<BootstrapSessionDeps, 'bindings' | 'timers' | 'now' | 'resolveAgent'> & {
    repositories: Pick<BootstrapSessionDeps['repositories'], 'getRepository'>;
    sessions: Pick<
      BootstrapSessionDeps['sessions'],
      'getLiveSession' | 'activateEmbeddedAgentWorker' | 'initialPromptAttached' | 'sessionExists'
    >;
  };
  sessions: {
    managedSessionState(sessionId: string): ManagedSessionState;
    /** The function the UI uses to add a worker. */
    createWorker(sessionId: string, params: CreateWorkerParams): Promise<Worker | null>;
  };
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn' | 'error' | 'debug'>;
  /** Called at the end of each look, for the records that are gone. */
  looked?: () => void;
}

/** What one look saw missing of one session. */
interface Missing {
  worker: boolean;
  /** Keys of config timers. */
  timers: Set<string>;
}

interface TimerLook {
  missing: boolean;
  /** The bound timer, when it is registered for a worker the session no longer has. */
  orphanedTimerId?: string;
}

/** A pause, a deletion or the server's shutdown refused the action: nothing went wrong. */
function refused(error: unknown): boolean {
  return (
    error instanceof SessionPausingError ||
    error instanceof SessionDeletingError ||
    error instanceof ServerStoppingError
  );
}

export class ManagedSessionCheck {
  private readonly timing: CheckTiming;
  private readonly logger: NonNullable<ManagedSessionCheckDeps['logger']>;
  private period: ReturnType<typeof setInterval> | undefined;
  /** Sessions waiting to be looked at again. */
  private readonly confirming = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last reason each config timer could not be created for, so that one reason is logged once. */
  private readonly timerFailures = new Map<string, string>();
  /** Entries whose unregistered repository has been logged, until a worker exists again. */
  private readonly repositoryMissing = new Set<string>();
  private looking: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly deps: ManagedSessionCheckDeps,
    timing: Partial<CheckTiming> = {},
  ) {
    this.timing = { ...CHECK_TIMING_DEFAULTS, ...timing };
    this.logger = deps.logger ?? defaultLogger;
  }

  start(): void {
    if (this.stopped || this.period !== undefined) return;
    this.period = setInterval(() => void this.look(), this.timing.periodMs);
  }

  /** No look and no second look happens after this. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.period);
    for (const timer of this.confirming.values()) clearTimeout(timer);
    this.confirming.clear();
  }

  /** @internal Exported for testing. Resolves when the look that is running, if any, has ended. */
  whenLooked(): Promise<void> {
    return this.looking ?? Promise.resolve();
  }

  /** One look at every record; none while the one before is still running. Never rejects. */
  private look(): Promise<void> {
    if (this.stopped || this.looking !== null) return Promise.resolve();
    this.looking = this.lookAtRecords().finally(() => {
      this.looking = null;
    });
    return this.looking;
  }

  private async lookAtRecords(): Promise<void> {
    for (const record of this.deps.keeper.records()) {
      if (this.stopped) return;
      if (!holdsSession(record)) continue;
      try {
        if (await this.rowIsGone(record)) {
          this.deps.keeper.forgetSession(record.sessionId);
          continue;
        }
        const missing = await this.lookAt(record);
        if (missing !== null) this.confirmLater(record, missing);
      } catch (error) {
        this.unknown(record, error);
      }
    }
    this.deps.looked?.();
  }

  /** A deletion the keeper was not told of. Asked only of a session that is not running. */
  private async rowIsGone({ sessionId }: HeldRecord): Promise<boolean> {
    const { sessions } = this.deps.ports;
    return sessions.getLiveSession(sessionId) === undefined && !(await sessions.sessionExists(sessionId));
  }

  /** What one session lacks; null when nothing, or when it may not be touched. */
  private async lookAt(record: HeldRecord): Promise<Missing | null> {
    const live = this.touchable(record.sessionId);
    const plan = this.deps.entries.get(record.key);
    if (live === undefined || plan === undefined) return null;
    this.settleSeries(record.sessionId, live);
    const hasWorker = live.workers.some(canReceiveNotifications);
    if (hasWorker) this.repositoryMissing.delete(record.key);

    const missing: Missing = {
      worker: !hasWorker && this.deps.keeper.recreationOf(record.sessionId)?.gaveUp === null,
      timers: new Set(),
    };
    for (const timer of plan.entry.timers ?? []) {
      try {
        if ((await this.lookAtTimer(record, live, timer)).missing) missing.timers.add(timer.key);
      } catch (error) {
        this.unknown(record, error);
      }
    }
    return missing.worker || missing.timers.size > 0 ? missing : null;
  }

  /** Bring the series of the session's workers up to date with the workers it has. */
  private settleSeries(sessionId: string, live: BootstrapLiveSession): void {
    const { keeper, ports } = this.deps;
    keeper.dropMissingWorkers(sessionId, new Set(live.workers.map((worker) => worker.id)));
    const recreation = keeper.recreationOf(sessionId);
    if (recreation === undefined) return;
    const now = ports.now().getTime();
    const stable = live.workers
      .filter(canReceiveNotifications)
      .some((worker) => now - Date.parse(worker.createdAt) >= keeper.limits.stableUptimeMs);
    if (stable) {
      recreation.count = 0;
      recreation.gaveUp = null;
    }
  }

  private confirmLater(record: HeldRecord, missing: Missing): void {
    const { sessionId } = record;
    if (this.stopped || this.confirming.has(sessionId)) return;
    this.confirming.set(
      sessionId,
      setTimeout(() => {
        this.confirming.delete(sessionId);
        this.deps.keeper.enqueue(sessionId, (current) => this.repair(record, missing, current));
      }, this.timing.confirmMs),
    );
  }

  /** The second look and the repair, as one turn of the queue: the worker first, then its timers. */
  private async repair(record: HeldRecord, missing: Missing, current: () => boolean): Promise<void> {
    const plan = this.deps.entries.get(record.key);
    if (plan === undefined) return;
    const live = this.touchable(record.sessionId);
    if (live === undefined) return;
    if (missing.worker && !live.workers.some(canReceiveNotifications)) {
      await this.recreateWorker(record, plan, current);
    }
    await this.repairTimers(record, missing.timers, current);
  }

  /** Make the config timers of `keys` (all of the entry's without it) for a session that is running. */
  async repairTimers(
    record: HeldRecord,
    keys: ReadonlySet<string> | undefined,
    current: () => boolean,
  ): Promise<void> {
    for (const timer of this.deps.entries.get(record.key)?.entry.timers ?? []) {
      if (keys !== undefined && !keys.has(timer.key)) continue;
      // Asked again for each: a pause or a delete may have begun during the step before.
      const session = current() ? this.touchable(record.sessionId) : undefined;
      if (session === undefined) return;
      try {
        await this.recreateTimer(record, session, timer);
      } catch (error) {
        this.unknown(record, error);
      }
    }
  }

  private async recreateWorker(
    record: HeldRecord,
    plan: BootstrapEntryPlan,
    current: () => boolean,
  ): Promise<void> {
    const { keeper, ports, sessions } = this.deps;
    const { key, sessionId } = record;
    const recreation = keeper.recreationOf(sessionId);
    if (recreation === undefined || recreation.gaveUp !== null) return;
    if (recreation.count >= keeper.limits.maxStarts) return this.giveUp(record, recreation, 'limit');

    // Not there: which agent is meant cannot be told, so nothing is made and nothing counted.
    const repository = plan.repositoryId === undefined ? undefined : ports.repositories.getRepository(plan.repositoryId);
    if (repository === undefined) {
      if (this.repositoryMissing.has(key)) return;
      this.repositoryMissing.add(key);
      this.logger.warn(
        { event: 'managed_worker_recreate_skipped', key, sessionId, reason: 'repository-not-registered' },
        'A deleted agent worker cannot be created again: the repository is not registered',
      );
      return;
    }
    this.repositoryMissing.delete(key);
    const agent = ports.resolveAgent(plan.entry.agent, repository);
    if (!agent.ok) return this.giveUp(record, recreation, 'agent-unresolved');
    const model = plan.entry.model !== undefined ? { model: plan.entry.model } : {};
    const params: CreateWorkerParams =
      agent.embeddedAgentId !== undefined
        ? { type: 'embedded-agent', embeddedAgentId: agent.embeddedAgentId, ...model }
        : { type: 'agent', agentId: agent.agentId!, ...model };

    let worker: Worker | null;
    try {
      worker = await sessions.createWorker(sessionId, params);
    } catch (error) {
      // Taken by a pause, a deletion or the server's shutdown since the look: not a creation.
      if (refused(error)) return;
      recreation.count += 1;
      this.logger.warn(
        { key, sessionId, errorName: error instanceof Error ? error.name : 'unknown' },
        'Creating a deleted agent worker again failed',
      );
      if (recreation.count >= keeper.limits.maxStarts) this.giveUp(record, recreation, 'limit');
      return;
    }
    if (worker === null) return;
    recreation.count += 1;
    const workerId = worker.id;
    this.logger.info(
      { event: 'managed_worker_recreated', key, sessionId, workerId, attempt: recreation.count },
      'Deleted agent worker created again',
    );
    if (!current()) return;
    // A terminal agent started with its creation; an embedded agent is started here, as the pass does it.
    if (agent.embeddedAgentId !== undefined) {
      try {
        await nullIfSuperseded(ports.sessions.activateEmbeddedAgentWorker(sessionId, workerId));
      } catch (error) {
        if (error instanceof ServerStoppingError) return;
        this.logger.warn(
          { key, sessionId, workerId, errorName: error instanceof Error ? error.name : 'unknown' },
          'Activating the re-created embedded agent failed',
        );
      }
      if (!current()) return;
    }
    await keeper.sendRestartNotice(
      sessionId,
      workerId,
      'agent-recreate',
      ports.sessions.initialPromptAttached(sessionId, workerId),
    );
  }

  private giveUp(
    { key, sessionId }: HeldRecord,
    recreation: WorkerRecreation,
    reason: NonNullable<WorkerRecreation['gaveUp']>,
  ): void {
    recreation.gaveUp = reason;
    const fields = { event: 'managed_worker_recreate_gave_up', key, sessionId, attempts: recreation.count, reason };
    const message = 'A deleted agent worker is not created again: the server gave up';
    if (reason === 'agent-unresolved') this.logger.error(fields, message);
    else this.logger.warn(fields, message);
    this.deps.keeper.report({ kind: 'worker-not-created', key, sessionId, reason });
  }

  /** The pass's timer step for one entry of a session that is running. */
  private timerStep(record: HeldRecord, timer: BootstrapTimerEntry, dryRun: boolean) {
    const ctx: TimerStepContext = {
      deps: this.deps.ports,
      dryRun,
      logger: this.logger,
      mayStillAddTo: (sessionId) => this.deps.sessions.managedSessionState(sessionId) === 'touchable',
    };
    return applyTimer({ key: record.key }, { decision: 'exists', resourceId: record.sessionId }, timer, ctx);
  }

  /** Read only. */
  private async lookAtTimer(
    record: HeldRecord,
    live: BootstrapLiveSession,
    timer: BootstrapTimerEntry,
  ): Promise<TimerLook> {
    const step = await this.timerStep(record, timer, true);
    switch (step.decision) {
      case 'create':
      case 'recreate':
      case 'failed':
        return { missing: true };
      case 'exists': {
        this.timerFailures.delete(`${record.key}/${timer.key}`);
        // A timer stays registered until its next tick after its worker was deleted.
        const bound = step.resourceId === undefined ? undefined : this.deps.ports.timers.getTimer(step.resourceId);
        if (bound === undefined || live.workers.some((worker) => worker.id === bound.workerId)) {
          return { missing: false };
        }
        return { missing: true, orphanedTimerId: bound.id };
      }
      default:
        return { missing: false };
    }
  }

  private async recreateTimer(
    record: HeldRecord,
    live: BootstrapLiveSession,
    timer: BootstrapTimerEntry,
  ): Promise<void> {
    const look = await this.lookAtTimer(record, live, timer);
    if (!look.missing) return;
    if (look.orphanedTimerId !== undefined) {
      // Kept while there is no worker to create it for.
      if (!live.workers.some(canReceiveNotifications)) return;
      // A pause or a delete may have begun during the look above.
      if (this.touchable(record.sessionId) === undefined) return;
      this.deps.ports.timers.deleteTimer(look.orphanedTimerId);
    }

    const step = await this.timerStep(record, timer, false);
    const key = `${record.key}/${timer.key}`;
    const { sessionId } = record;
    if (step.decision === 'create' || step.decision === 'recreate') {
      this.timerFailures.delete(key);
      this.logger.info(
        { event: 'managed_timer_recreated', key, sessionId, timerId: step.resourceId },
        'Deleted config timer created again',
      );
    } else if (step.decision === 'failed') {
      const reason = step.reason ?? 'unknown';
      if (this.timerFailures.get(key) === reason) return;
      this.timerFailures.set(key, reason);
      this.logger.warn(
        { event: 'managed_timer_recreate_failed', key, sessionId, reason },
        'A deleted config timer could not be created again',
      );
    }
  }

  /** The running session, when the server may add to it. */
  private touchable(sessionId: string): BootstrapLiveSession | undefined {
    if (this.deps.sessions.managedSessionState(sessionId) !== 'touchable') return undefined;
    return this.deps.ports.sessions.getLiveSession(sessionId);
  }

  /** A read that failed says nothing: nothing is repaired and nothing counted. */
  private unknown({ key, sessionId }: HeldRecord, error: unknown): void {
    this.logger.debug(
      { key, sessionId, errorName: error instanceof Error ? error.name : 'unknown' },
      'A managed session could not be looked at',
    );
  }
}
