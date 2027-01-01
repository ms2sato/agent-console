/**
 * The session keeper's fourth repair: an entry without a session gets one. A deleted session is looked at
 * a moment after its deletion and at the end of each periodic look; an entry the start-up pass ended
 * without a session only at the latter. The pass's own function decides what is made. The records and the queue are the keeper's.
 * Spec: docs/design/bootstrap-config.md, "A deleted session".
 *
 * Its log lines are a contract (ids and entry keys only, never a path).
 */
import { createLogger } from '../../lib/logger.js';
import {
  ensureEntrySession,
  sessionFolder,
  type BootstrapEntryPlan,
  type BootstrapSessionDeps,
  type SessionOutcome,
} from './apply-sessions.js';
import { relinkChild } from './relink-child.js';
import { holdsSession, type HeldRecord, type KeptRecord, type ManagedSessionKeeper } from './managed-session-keeper.js';
import type { ManagedSessionCheck } from './managed-session-check.js';

const defaultLogger = createLogger('bootstrap-keeper');

const MINUTE_MS = 60_000;

/** How long an entry is without a session before a person is told. */
export const SESSION_STILL_MISSING_MS = 20 * MINUTE_MS;

export interface RecreationTiming {
  /** From a deletion to the first attempt, and between looks at a worktree deletion that is still running. */
  waitMs: number;
  /** Creations that made a session, or may have, per entry, in any `windowMs`. */
  maxCreations: number;
  windowMs: number;
  /** The wait after the first, second, ... failure in a row; the last one repeats. */
  retryDelaysMs: readonly number[];
  /** From an entry being without a session to telling a person. */
  stillMissingMs: number;
}

/** Read when a recreation is constructed. Only tests and the smoke change it. */
export const RECREATION_TIMING_DEFAULTS: RecreationTiming = {
  waitMs: 5_000,
  maxCreations: 2,
  windowMs: 24 * 60 * MINUTE_MS,
  retryDelaysMs: [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS],
  stillMissingMs: SESSION_STILL_MISSING_MS,
};

export interface ManagedSessionRecreationDeps {
  keeper: ManagedSessionKeeper;
  /** The config's entries by key. */
  entries: ReadonlyMap<string, BootstrapEntryPlan>;
  /** The session pass's ports. */
  ports: BootstrapSessionDeps;
  timers: Pick<ManagedSessionCheck, 'repairTimers'>;
  /** Whether a deletion of the worktree at this path is running. */
  isWorktreeDeletionInProgress(path: string): boolean;
  /** Whether the keeper may still add to the session: it is running and nothing is ending it. */
  isSessionTouchable(sessionId: string): boolean;
  /** Sends a session to the connected clients. */
  broadcastSession(sessionId: string): Promise<void>;
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn' | 'error' | 'debug'>;
}

/** What is remembered about one entry, in memory. */
interface EntryHistory {
  /** When the record was marked gone. */
  goneAt?: number;
  /** When each creation that made a session, or may have, was made. */
  creations: number[];
  /** Failures in a row, and the time before which nothing is tried again. */
  failures: number;
  retryAt: number;
  /** The last line about why nothing was made, so that one reason is logged once. */
  problem?: string;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** What the failure line says when the creation reported no error of its own. */
const CREATION_FAILED = 'CreationFailed';

export class ManagedSessionRecreation {
  private readonly timing: RecreationTiming;
  private readonly logger: NonNullable<ManagedSessionRecreationDeps['logger']>;
  private readonly history = new Map<string, EntryHistory>();
  private readonly waits = new Map<string, ReturnType<typeof setTimeout>>();
  /** By entry key: running out means the entry may still be without a session. */
  private readonly missing = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly deps: ManagedSessionRecreationDeps,
    timing: Partial<RecreationTiming> = {},
  ) {
    this.timing = { ...RECREATION_TIMING_DEFAULTS, ...timing };
    this.logger = deps.logger ?? defaultLogger;
    deps.keeper.onSessionGone((record) => {
      this.historyOf(record.key).goneAt = this.now();
      this.waitThenRun(record.key);
      this.awaitStillMissing(record.key);
    });
    deps.keeper.onStop(() => {
      for (const timer of [...this.waits.values(), ...this.missing.values()]) clearTimeout(timer);
      this.waits.clear();
      this.missing.clear();
    });
    for (const record of deps.keeper.records()) {
      if (record.gone) this.awaitStillMissing(record.key);
    }
  }

  /** Look at every record that is gone, in the keeper's queue. */
  requestRun(): void {
    this.deps.keeper.enqueueRecreation(() => this.run());
  }

  /** The records are in the pass's order, so a parent is created before its children are looked at. */
  private async run(): Promise<void> {
    for (const record of this.deps.keeper.records()) {
      if (this.deps.keeper.isStopped) return;
      const plan = this.deps.entries.get(record.key);
      if (!record.gone || plan === undefined) continue;
      try {
        await this.recreate(record, plan);
      } catch (error) {
        this.failed(record, 'failed', errorNameOf(error));
      }
    }
  }

  private async recreate(record: KeptRecord, plan: BootstrapEntryPlan): Promise<void> {
    const { keeper, ports } = this.deps;
    const { key } = record;
    const history = this.historyOf(key);
    const now = this.now();
    const previousSessionId = record.sessionId;
    // A deletion is waited out; an entry that never had a session has none to wait for.
    if (previousSessionId !== undefined) {
      if (history.goneAt === undefined) return;
      // Too early, also by the millisecond a timer can fire ahead of the clock: look again when it is due.
      const left = this.timing.waitMs - (now - history.goneAt);
      if (left > 0) {
        this.waitThenRun(key, left);
        return;
      }
    }
    // The folder goes first and its sessions after: until that is over, something is still being removed.
    if (record.folder !== undefined && this.deps.isWorktreeDeletionInProgress(record.folder)) {
      this.waitThenRun(key);
      return;
    }
    if (now < history.retryAt) return;

    // Without a parent session nothing is created (see `mayAdd`), but a session that is there is still taken.
    const parentKey = plan.parentKey;
    const parent =
      parentKey === undefined ? undefined : { key: parentKey, resourceId: this.parentSessionId(parentKey) };
    const repositoryId = (await ports.bindings.find('repository', plan.repository))?.resourceId;
    if (repositoryId === undefined || ports.repositories.getRepository(repositoryId) === undefined) {
      this.once(history, 'skipped', () =>
        this.logger.warn(
          { event: 'managed_session_recreate_skipped', key, previousSessionId, reason: 'repository-not-registered' },
          'A deleted session cannot be created again: the repository is not registered',
        ),
      );
      return;
    }

    let tried = false;
    let refused = false;
    let madeSessionId: string | undefined;
    let outcome: SessionOutcome | undefined;
    let thrown: unknown;
    let leftASession = false;
    let leftUnknown = false;
    await keeper.holdingExits(async () => {
      try {
        outcome = await ensureEntrySession(
          plan,
          parent,
          repositoryId,
          { deps: ports, dryRun: false, logger: this.logger },
          {
            beforeCreate: ({ reuseWorktreePath }) => {
              if (!this.mayAdd(record, parentKey, reuseWorktreePath)) return false;
              refused = this.creationsInWindow(history) >= this.timing.maxCreations;
              tried = !refused;
              return !refused;
            },
            created: (sessionId) => {
              madeSessionId = sessionId;
              this.countCreation(history);
              keeper.takeSession(key, sessionId);
            },
          },
        );
      } catch (error) {
        thrown = error;
      }
      // Another session took the entry's place: its held exits are judged like a new one's.
      const taken = outcome?.decision === 'adopt' || outcome?.decision === 'exists' ? outcome.resourceId : undefined;
      if (madeSessionId === undefined && taken !== undefined) keeper.takeSession(key, taken);
      // A creation that failed can have left its session behind; the next look adopts it.
      if (tried && !holdsSession(record) && outcome?.decision !== 'deferred') {
        const leftIds = await this.sessionIdsOn(repositoryId, plan.entry.branch);
        leftUnknown = leftIds === undefined;
        if (leftIds !== undefined && leftIds.length > 0) {
          leftASession = true;
          keeper.leaveSessions(key, leftIds);
        }
      }
    });
    if (keeper.isStopped) return;

    if (refused) {
      this.giveUp(record, history);
      return;
    }
    if (holdsSession(record)) {
      if (madeSessionId !== undefined && outcome?.decision === 'failed') {
        // The session is there; a step after its creation was not done.
        this.logger.warn(
          { key, sessionId: madeSessionId, reason: outcome.reason },
          'A session created again was not set up completely',
        );
      }
      const made = outcome?.decision === 'create' ? 'create' : 'recreate';
      await this.afterTaken(record, history, previousSessionId, madeSessionId !== undefined ? made : outcome?.decision);
      return;
    }
    if (outcome?.decision === 'deferred') return;

    if (!tried) {
      if (thrown !== undefined) this.failed(record, 'failed', errorNameOf(thrown));
      else this.failed(record, 'blocked', outcome?.reason ?? 'unknown');
      return;
    }
    // A session that was made was counted when it was made.
    if (leftASession) {
      if (madeSessionId === undefined) this.countCreation(history);
      return;
    }
    // A session may have been left: counting one too many keeps the limit.
    if (leftUnknown && madeSessionId === undefined) this.countCreation(history);
    this.failed(record, 'failed', thrown !== undefined ? errorNameOf(thrown) : CREATION_FAILED);
  }

  private parentSessionId(parentKey: string): string | undefined {
    const parent = this.deps.keeper.record(parentKey);
    return parent !== undefined && holdsSession(parent) ? parent.sessionId : undefined;
  }

  /**
   * Asked right before a creation, after every read it needed: what was true when the attempt began may
   * not be any more. A refusal here is not a failure; a later run looks again.
   */
  private mayAdd(record: KeptRecord, parentKey: string | undefined, reuseWorktreePath: string | undefined): boolean {
    if (this.deps.keeper.isStopped) return false;
    for (const folder of [record.folder, reuseWorktreePath]) {
      if (folder !== undefined && this.deps.isWorktreeDeletionInProgress(folder)) {
        this.waitThenRun(record.key);
        return false;
      }
    }
    if (parentKey === undefined) return true;
    const parentSessionId = this.parentSessionId(parentKey);
    return parentSessionId !== undefined && this.deps.isSessionTouchable(parentSessionId);
  }

  /** Undefined when they cannot be read: unknown, not none. */
  private async sessionIdsOn(repositoryId: string, branch: string): Promise<readonly string[] | undefined> {
    try {
      return await this.deps.ports.sessions.findIdsByBranch(repositoryId, branch);
    } catch {
      return undefined;
    }
  }

  /** The entry has a session again: say so, send it, and bring what hangs on it up to date. */
  private async afterTaken(
    record: HeldRecord,
    history: EntryHistory,
    previousSessionId: string | undefined,
    decision: SessionOutcome['decision'] | undefined,
  ): Promise<void> {
    const { keeper, ports } = this.deps;
    const { key, sessionId } = record;
    history.goneAt = undefined;
    history.failures = 0;
    history.retryAt = 0;
    history.problem = undefined;
    clearTimeout(this.waits.get(key));
    this.waits.delete(key);
    if (decision !== 'exists') {
      this.logger.info(
        { event: 'managed_session_recreated', key, previousSessionId, sessionId, decision },
        previousSessionId === undefined
          ? 'A session was created for a config entry that had none'
          : 'A deleted session was created again',
      );
    }
    record.folder = await sessionFolder(ports, sessionId);
    try {
      await this.deps.broadcastSession(sessionId);
    } catch (error) {
      this.logger.warn({ key, sessionId, errorName: errorNameOf(error) }, 'Failed to send a managed session to the clients');
    }
    for (const child of keeper.records()) {
      if (!holdsSession(child) || this.deps.entries.get(child.key)?.parentKey !== key) continue;
      await this.relink(child, sessionId);
    }
    // A child session that was taken, not created, can still name another parent.
    const parentKey = this.deps.entries.get(key)?.parentKey;
    if (parentKey !== undefined && (decision === 'exists' || decision === 'adopt')) {
      const parentSessionId = this.parentSessionId(parentKey);
      if (parentSessionId !== undefined) await this.relink(record, parentSessionId);
    }
    await this.deps.timers.repairTimers(record, undefined, () => !keeper.isStopped && holdsSession(record));
  }

  private async relink(child: HeldRecord, parentSessionId: string): Promise<void> {
    const { sessions, sendSessionMessage } = this.deps.ports;
    const { key, sessionId } = child;
    const notUpdated = (why: { reason?: string; errorName?: string }): void => {
      const entered = !child.parentLinkNotUpdated;
      child.parentLinkNotUpdated = true;
      this.logger.warn(
        { event: 'managed_child_link_not_updated', key, sessionId, parentSessionId, ...why },
        'A child session was not pointed at its new parent session',
      );
      if (entered) this.deps.keeper.report({ kind: 'child-link', key, sessionId, parentSessionId });
    };
    try {
      const childSession = await sessions.findSession(sessionId);
      // Deleted and not yet seen: it is created again with the new parent.
      if (childSession === undefined && !(await sessions.sessionExists(sessionId))) return;
      const parentSession = await sessions.findSession(parentSessionId);
      if (childSession === undefined || parentSession === undefined) return notUpdated({ reason: 'session could not be read' });
      const outcome = await relinkChild(childSession, parentSession, {
        sessionExists: sessions.sessionExists,
        setParentLink: sessions.setParentLink,
        sendSessionMessage,
      });
      switch (outcome.kind) {
        case 'unchanged':
          if (childSession.parentSessionId !== parentSessionId) notUpdated({});
          return;
        case 'failed':
          return notUpdated(outcome.why);
        case 'relinked':
          child.parentLinkNotUpdated = false;
          this.logger.info(
            {
              event: 'managed_child_relinked',
              key,
              sessionId,
              previousParentSessionId: outcome.previousParentSessionId,
              parentSessionId,
            },
            'A child session was pointed at its new parent session',
          );
          if (outcome.messageFailure !== undefined) {
            this.logger.warn(
              { event: 'managed_child_message_failed', key, sessionId, parentSessionId, ...outcome.messageFailure },
              'A child session could not be told of its new parent session',
            );
          }
          return;
        default: {
          const _exhaustive: never = outcome;
          throw new Error(`Unhandled relink outcome: ${JSON.stringify(_exhaustive)}`);
        }
      }
    } catch (error) {
      notUpdated({ errorName: errorNameOf(error) });
    }
  }

  private giveUp(record: KeptRecord, history: EntryHistory): void {
    if (record.sessionGaveUp) return;
    record.sessionGaveUp = true;
    this.logger.warn(
      {
        event: 'managed_session_recreate_gave_up',
        key: record.key,
        previousSessionId: record.sessionId,
        count: this.creationsInWindow(history),
      },
      'A deleted session is not created again: it was already created too often',
    );
    this.deps.keeper.report({ kind: 'session-not-created', key: record.key, previousSessionId: record.sessionId });
  }

  private awaitStillMissing(key: string): void {
    clearTimeout(this.missing.get(key));
    this.missing.set(key, setTimeout(() => this.stillMissing(key), this.timing.stillMissingMs));
  }

  private stillMissing(key: string): void {
    this.missing.delete(key);
    const record = this.deps.keeper.record(key);
    // A given-up creation has been told as such.
    if (record === undefined || holdsSession(record) || record.sessionGaveUp) return;
    const parentKey = this.deps.entries.get(key)?.parentKey;
    // A child cannot be made without its parent: its time starts over.
    if (parentKey !== undefined && this.parentSessionId(parentKey) === undefined) return this.awaitStillMissing(key);
    this.deps.keeper.report({ kind: 'session-still-missing', key, previousSessionId: record.sessionId });
  }

  /** Nothing was made: the next attempt waits longer each time, and one reason is logged once. */
  private failed(record: KeptRecord, kind: 'failed' | 'blocked', why: string): void {
    const history = this.historyOf(record.key);
    const delays = this.timing.retryDelaysMs;
    history.retryAt = this.now() + delays[Math.min(history.failures, delays.length - 1)]!;
    history.failures += 1;
    this.once(history, `${kind}:${why}`, () =>
      this.logger.warn(
        kind === 'blocked'
          ? { event: 'managed_session_recreate_blocked', key: record.key, reason: why }
          : { event: 'managed_session_recreate_failed', key: record.key, errorName: why },
        'A deleted session could not be created again',
      ),
    );
  }

  private once(history: EntryHistory, problem: string, log: () => void): void {
    if (history.problem === problem) return;
    history.problem = problem;
    log();
  }

  private countCreation(history: EntryHistory): void {
    history.creations.push(this.now());
  }

  private creationsInWindow(history: EntryHistory): number {
    const from = this.now() - this.timing.windowMs;
    history.creations = history.creations.filter((at) => at > from);
    return history.creations.length;
  }

  private historyOf(key: string): EntryHistory {
    let history = this.history.get(key);
    if (history === undefined) {
      history = { creations: [], failures: 0, retryAt: 0 };
      this.history.set(key, history);
    }
    return history;
  }

  private waitThenRun(key: string, delayMs = this.timing.waitMs): void {
    clearTimeout(this.waits.get(key));
    this.waits.set(
      key,
      setTimeout(() => {
        this.waits.delete(key);
        this.requestRun();
      }, delayMs),
    );
  }

  private now(): number {
    return this.deps.ports.now().getTime();
  }
}
