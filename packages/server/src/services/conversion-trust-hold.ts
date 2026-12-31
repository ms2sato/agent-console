/**
 * Holds the text the server would type into a builtin Claude Code terminal after
 * a session was converted to a shared account, until the CLI has started the
 * conversation: a CLI waiting at its folder-trust dialog would take a typed
 * Enter as "No, exit". The server never answers or records trust itself.
 *
 * A hold exists per worker from the start of a gated flush until its stored rows
 * were written to the PTY, or until the PTY goes away (rows kept). While it
 * exists, what arrives for the worker is stored instead of typed. A read that
 * fails keeps the hold; only a host with no `/proc` gets no hold at all.
 *
 * Restarting such a terminal marks the worker from just before the old PTY is
 * killed, so that nothing is typed while it is not yet decided whether the new
 * CLI is held.
 *
 * See docs/design/shared-orchestrator-session.md "Holding the completion message".
 */
import { randomUUID } from 'crypto';
import * as path from 'path';
import type { AppServerMessage, Todo } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { ValidationError } from '../lib/errors.js';
import { composeDeferredReadMore, composePausedDigest, toPausedDigestEntry, type PausedDigestEntry } from '../lib/paused-digest.js';
import { writePtyNotification, type WritePtyNotificationParams } from '../lib/pty-notification.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import { emitTodosUpdated } from '../lib/todo-triggers.js';
import { writeFileInTrustedDir } from '../lib/trusted-file-write.js';
import type {
  DeferredWorkerNotificationRecord,
  DeferredWorkerNotificationRepository,
} from '../repositories/deferred-worker-notification-repository.js';
import type { TodoRepository } from '../repositories/todo-repository.js';
import { CLAUDE_CODE_AGENT_ID } from './agent-manager.js';
import { readAgentWorkerConfigDir } from './claude-config-dir.js';
import type { readLiveConversation } from './claude-live-session.js';
import { readClaudeConversationRecord } from './agents/current-conversation.js';
import { SENDER } from './conversion-message-queue.js';
import type { InternalSession } from './internal-types.js';
import type { PtySpawnRequest } from './user-mode.js';
import type { InternalAgentWorker } from './worker-types.js';
import type { PtyInstance } from '../lib/pty-provider.js';

const logger = createLogger('conversion-trust-hold');

export const CONVERSION_HOLD_REFUSAL =
  'The agent is not ready: answer the prompt in the terminal first. Your message was not sent.';

export class ConversionHoldRefusedError extends ValidationError {
  constructor() {
    super(CONVERSION_HOLD_REFUSAL);
    this.name = 'ConversionHoldRefusedError';
  }
}

const TODO_TITLE = 'Answer the prompt in the terminal';
/** Why the latest read of the CLI's state failed; the only part of a failure that is logged or shown. */
type ReadFailure = 'timeout' | 'error' | 'unreadable';
/** `started`: deliver. `waiting`: the CLI has not started the conversation. */
type Look = 'started' | 'waiting' | ReadFailure;
/** The reason both readers give for a read that ran out of time. */
const TIMED_OUT = 'timed out';
const recordFailure = (reason: string): ReadFailure => (reason === TIMED_OUT ? 'timeout' : 'unreadable');
const unreadLine = (kind: ReadFailure) =>
  `The server could not check the terminal (${kind}). It checks again when the terminal shows new output.`;
const todoBody = (account: string, failure: ReadFailure | null) =>
  `This session now runs as ${account}. Its agent has not received the completion message yet, because the CLI in the terminal is waiting for an answer (for example, whether to trust this folder) or has exited. Open the terminal and answer it. Pressing Enter alone selects "No, exit". If the agent has ended, choose Restart Session in the session settings menu, then Continue (-c). If it ends again at once with "No conversation found", restart with New Session. The message is delivered once the agent is running.` +
  (failure === null ? '' : `\n${unreadLine(failure)}`);
const todoIdPrefix = (sessionId: string, workerId: string) => `conversion-hold:${sessionId}:${workerId}:`;

/** Output followed by this much silence triggers one look at the CLI's record. */
const QUIET_MS = 1_000;
/** A digest's delayed Enter must have been sent before the next digest is typed, or the two merge. */
export const SUBMIT_SETTLE_MS = 500;
const CONFIG_DIR_TIMEOUT_MS = 20_000;
const RECORD_READ_TIMEOUT_MS = 30_000;

/** How the CLI's record is looked at; production uses the defaults. */
export interface ConversionTrustHoldSeams {
  /** Whether this host can look at all (the reader needs `/proc`). */
  canLook?: () => Promise<boolean>;
  readConfigDir?: typeof readAgentWorkerConfigDir;
  readLive?: typeof readLiveConversation;
  quietMs?: number;
  submitSettleMs?: number;
}

export interface ConversionTrustHoldDeps extends ConversionTrustHoldSeams {
  repository: DeferredWorkerNotificationRepository;
  todoRepository: TodoRepository | null;
  getSession: (sessionId: string) => InternalSession | undefined;
  isPausing: (sessionId: string) => boolean;
  isSharedUserId: (userId: string) => boolean;
  resolveSpawnUsername: (createdBy: string | undefined) => Promise<string>;
  getRepositoryEnvVars: (sessionId: string) => Promise<Record<string, string>>;
  spawnPty: (request: PtySpawnRequest) => PtyInstance;
  getPathResolver: (session: InternalSession) => SessionDataPathResolver;
  waitForWorkerReady: (sessionId: string, workerId: string) => Promise<void>;
  writeInput: (sessionId: string, workerId: string, data: string) => boolean;
  broadcast: (msg: AppServerMessage) => void;
}

interface FlushTimes {
  /** Null when unknown; the digest then reports the earliest entry's arrival. */
  pausedAt: string | null;
  resumedAt: string;
}

/** What is being stored for a worker, so that the end of a wait cannot pass it by. */
interface StoreTracker {
  /** Stores in flight, and how many were ever started. */
  readonly pending: Set<Promise<unknown>>;
  stored: number;
}

/**
 * A worker being restarted. While the entry exists, what arrives for it is
 * stored; while `deciding`, what a person sends is
 * refused too. To the restart that set it, it is the token that ends it.
 */
export interface RestartMark extends StoreTracker {
  /** True until the restart path has decided whether the new CLI is held. */
  deciding: boolean;
  /** Ends the current pause between two replayed rows early. */
  wake: (() => void) | null;
}

export interface ConversionHold extends StoreTracker {
  readonly sessionId: string;
  readonly workerId: string;
  /** The worker object the hold was opened for; a restart makes another one. */
  readonly worker: InternalAgentWorker;
  readonly times: FlushTimes;
  ended: boolean;
  /** Set by the first look; output before it triggers nothing. */
  armed: boolean;
  reading: Promise<void> | null;
  queued: boolean;
  quietTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the current pause between two digests early. */
  wake: (() => void) | null;
  /** Rows already typed, so that a failed delete is not followed by typing them again. */
  readonly typed: Set<string>;
  /** Set by the first successful read of it; a failed one is not kept. */
  configDir: string | undefined;
  /** Kind of the last failure that was logged; a repeat of it is not. */
  warnedFailure: ReadFailure | null;
  readonly onOutput: () => void;
}

// Narrower than InternalAgentWorker, so that "not gated" still leaves the other agents' workers.
function isGatedWorker(worker: unknown): worker is InternalAgentWorker & { agentId: typeof CLAUDE_CODE_AGENT_ID } {
  const candidate = worker as InternalAgentWorker;
  return candidate.type === 'agent' && candidate.agentId === CLAUDE_CODE_AGENT_ID;
}

function isConversionRow(row: DeferredWorkerNotificationRecord): boolean {
  const entry = toPausedDigestEntry(row);
  return entry !== null && isConversionEntry(entry);
}

function isConversionEntry(entry: PausedDigestEntry): boolean {
  return (entry.params.fields as Record<string, unknown> | undefined)?.from === SENDER;
}

const keyOf = (sessionId: string, workerId: string) => `${sessionId}:${workerId}`;

/** Make `to` wait for the stores `from` still has in flight; each counts as stored when it lands. */
function carryStores(from: StoreTracker, to: StoreTracker): void {
  for (const store of from.pending) {
    to.pending.add(store);
    const settled = () => {
      to.pending.delete(store);
      to.stored += 1;
    };
    void store.then(settled, settled);
  }
}

export class ConversionTrustHolds {
  private readonly holds = new Map<string, ConversionHold>();
  /** Todo writes per worker run one after another, so that two are never open. */
  private readonly todoWrites = new Map<string, Promise<void>>();
  /** Workers whose hold ended without delivery; their next restart is gated. */
  private readonly undelivered = new Set<string>();
  private readonly restarting = new Map<string, RestartMark>();
  /** Whether this host can look at a CLI at all; decided by the first gated flush. */
  private lookSupported: boolean | undefined;
  private disposed = false;

  constructor(private readonly deps: ConversionTrustHoldDeps) {}

  isHeld(sessionId: string, workerId: string): boolean {
    return this.holds.has(keyOf(sessionId, workerId));
  }

  /** Whether a composer send must not reach the worker's PTY. */
  refusesInput(sessionId: string, workerId: string): boolean {
    return this.isHeld(sessionId, workerId) || this.restarting.get(keyOf(sessionId, workerId))?.deciding === true;
  }

  /** Whether a server notification for the worker is stored instead of typed. */
  storesNotifications(sessionId: string, workerId: string): boolean {
    return this.isHeld(sessionId, workerId) || this.restarting.has(keyOf(sessionId, workerId));
  }

  /**
   * Called right before a restart kills the worker's PTY, with nothing awaited
   * between this and the kill. Followed by {@link flushRestartedWorker}, or by
   * {@link abortRestart} with the returned mark when the restart did not
   * complete. Undefined when the restart is not marked. A mark an earlier
   * restart still has is taken over, whatever the worker runs by now.
   */
  markRestarting(session: InternalSession, worker: InternalAgentWorker): RestartMark | undefined {
    if (this.disposed) return undefined;
    const key = keyOf(session.id, worker.id);
    const previous = this.restarting.get(key);
    if (!previous && (!isGatedWorker(worker) || !this.mightGate(session))) return undefined;
    this.dropMark(key);
    const mark: RestartMark = { deciding: true, pending: new Set(), stored: 0, wake: null };
    if (previous) carryStores(previous, mark);
    this.restarting.set(key, mark);
    return mark;
  }

  /**
   * The restart that set `mark` did not complete: the rows stay, and the next
   * resume or restart gates again. Does nothing once another mark replaced it.
   */
  abortRestart(sessionId: string, workerId: string, mark: RestartMark): void {
    const key = keyOf(sessionId, workerId);
    if (this.restarting.get(key) !== mark) return;
    this.dropMark(key);
    const hold = this.holds.get(key);
    if (hold) this.end(hold);
    if (this.deps.getSession(sessionId)) this.undelivered.add(key);
  }

  private dropMark(key: string): void {
    this.restarting.get(key)?.wake?.();
    this.restarting.delete(key);
  }

  /** A worker whose hold is open, or ended without delivery. */
  private mustGateAgain(sessionId: string, workerId: string): boolean {
    return this.isHeld(sessionId, workerId) || this.undelivered.has(keyOf(sessionId, workerId));
  }

  /** Whether a flush of this session needs {@link open}; false costs the caller nothing. */
  mightGate(session: InternalSession): boolean {
    if (session.createdBy !== undefined && this.deps.isSharedUserId(session.createdBy)) return true;
    return [...session.workers.keys()].some((workerId) => this.mustGateAgain(session.id, workerId));
  }

  private async canLook(sessionId: string): Promise<boolean> {
    this.lookSupported ??= await (this.deps.canLook ?? (() => Bun.file('/proc/self/stat').exists()))();
    if (!this.lookSupported) {
      logger.warn({ sessionId }, "This host has no /proc: delivering without a look at the CLI's state");
    }
    return this.lookSupported;
  }

  /**
   * A shared account owns the session and a conversion message is stored for any
   * of its workers: the folder prompt can be waiting in each of its terminals.
   */
  private isConvertedWithMessage(session: InternalSession, rows: DeferredWorkerNotificationRecord[]): boolean {
    return session.createdBy !== undefined && this.deps.isSharedUserId(session.createdBy) && rows.some(isConversionRow);
  }

  /** Open the holds of a flush of the whole session, before the workers are waited for. */
  async open(session: InternalSession, times: FlushTimes): Promise<ConversionHold[]> {
    const rows = await this.deps.repository.listBySession(session.id);
    const converted = this.isConvertedWithMessage(session, rows);
    const gated = [...session.workers.values()].filter(
      (worker): worker is InternalAgentWorker =>
        isGatedWorker(worker) && (converted || this.mustGateAgain(session.id, worker.id)),
    );
    if (gated.length === 0 || !(await this.canLook(session.id))) return [];
    if (this.deps.getSession(session.id) !== session || this.deps.isPausing(session.id)) return [];
    const opened: ConversionHold[] = [];
    for (const worker of gated) {
      const hold = this.create(session.id, worker, times);
      if (hold) opened.push(hold);
    }
    return opened;
  }

  /**
   * The flush of one restarted worker: gated when it was held (also by a hold
   * that ended without delivery), or, as in {@link open}, when a shared account
   * owns the session and a conversion message is stored for it. A marked worker
   * the gate does not apply to is replayed what was stored.
   * `mark` is what the restart got from {@link markRestarting}; it may be gone by
   * now or go during one of this flush's awaits, because the worker or session was
   * deleted or a later restart was over first. A later restart that installed its
   * own worker leaves this flush nothing to do; one that failed after its kill
   * leaves the session this worker without a terminal, and a hold opened for it
   * ends at once. The flush stands down only while another restart's mark is set.
   */
  async flushRestartedWorker(
    sessionId: string,
    workerId: string,
    wasHeld: boolean,
    mark: RestartMark | undefined,
  ): Promise<void> {
    const key = keyOf(sessionId, workerId);
    // Another restart has marked the worker: the flush is that restart's now.
    const superseded = () => {
      const current = this.restarting.get(key);
      return current !== undefined && current !== mark;
    };
    // Only a mark that is still set is replayed.
    const markStillSet = () => (this.restarting.get(key) === mark ? mark : undefined);
    // `restartAgentWorker` cannot reach the `superseded()` half today: nothing waits
    // on I/O between the restart gate's release and this call. Kept, or the branch
    // for a worker the gate does not apply to would `forget()` the later restart's mark.
    if (this.disposed || superseded()) return;
    try {
      const session = this.deps.getSession(sessionId);
      const worker = session?.workers.get(workerId);
      const previous = this.holds.get(key);
      if (previous && previous.worker !== worker) this.end(previous);
      if (!session || !worker) return;
      if (!isGatedWorker(worker)) {
        // Another agent: the gate is for the Claude Code CLI's folder prompt.
        const set = markStillSet();
        if (set && worker.type === 'agent') await this.replay(sessionId, worker, set);
        else await this.forget(sessionId, workerId);
        return;
      }
      let gated = wasHeld || this.undelivered.has(key);
      if (!gated) {
        const rows = await this.deps.repository.listBySession(sessionId);
        if (superseded()) return;
        gated = this.isConvertedWithMessage(session, rows);
      }
      // Not awaited once known, so that a held worker's new CLI is gated without a gap.
      if (gated && (this.lookSupported === true || (await this.canLook(sessionId)))) {
        if (superseded()) return;
        if (this.deps.getSession(sessionId)?.workers.get(workerId) !== worker || this.deps.isPausing(sessionId)) return;
        const hold = this.create(sessionId, worker, { pausedAt: null, resumedAt: new Date().toISOString() });
        if (!hold) return;
        if (mark) this.handOver(key, mark, hold);
        await this.deps.waitForWorkerReady(sessionId, workerId);
        await this.start(hold);
        return;
      }
      // Also reached when the look found no `/proc`, after an await.
      const set = markStillSet();
      if (set) await this.replay(sessionId, worker, set);
    } finally {
      // A mark still here was neither taken over by a hold nor replayed to its end.
      if (mark) this.abortRestart(sessionId, workerId, mark);
    }
  }

  /** The new hold takes over from the mark in one tick, with the stores still on their way. */
  private handOver(key: string, mark: RestartMark, hold: ConversionHold): void {
    carryStores(mark, hold);
    this.restarting.delete(key);
  }

  /**
   * The gate does not apply to the new CLI: type what is stored for the worker
   * as it would have been typed on arrival, the conversion message first, then
   * in the order received. Returns early, leaving the mark, when it cannot.
   */
  private async replay(sessionId: string, worker: InternalAgentWorker, mark: RestartMark): Promise<void> {
    const workerId = worker.id;
    const key = keyOf(sessionId, workerId);
    const stopped = () =>
      this.restarting.get(key) !== mark ||
      this.deps.isPausing(sessionId) ||
      !worker.pty ||
      this.deps.getSession(sessionId)?.workers.get(workerId) !== worker;

    mark.deciding = false;
    await this.deps.waitForWorkerReady(sessionId, workerId);
    for (;;) {
      if (stopped()) return;
      const storedBefore = mark.stored;
      const rows = (await this.deps.repository.listBySession(sessionId)).filter((row) => row.workerId === workerId);
      // The write below is synchronous, so nothing can change between this check and it.
      if (stopped()) return;
      const row = rows.find(isConversionRow) ?? rows[0];
      if (!row) {
        if (mark.pending.size === 0 && mark.stored === storedBefore) break;
        await Promise.allSettled([...mark.pending]);
        continue;
      }
      const entry = toPausedDigestEntry(row);
      if (entry) {
        const { written } = writePtyNotification({
          ...entry.params,
          writeInput: (data) => this.deps.writeInput(sessionId, workerId, data),
        } as WritePtyNotificationParams);
        if (!written) {
          logger.warn({ sessionId, workerId }, 'Failed to type a stored notification: the worker PTY is not active');
          return;
        }
      } else {
        logger.warn({ sessionId, rowId: row.id, workerId, kind: row.kind }, 'Skipping a corrupt deferred notification; deleting it');
      }
      await this.deps.repository.deleteByIds([row.id]);
      // Also after the last one: its delayed Enter must go out before anything else is typed.
      if (entry && this.restarting.get(key) === mark) await this.pause(mark);
    }
    // In the same tick as the last look, so that nothing is stored and then left behind.
    this.restarting.delete(key);
    this.undelivered.delete(key);
    await this.resolveTodo(sessionId, workerId);
  }

  /** First look at the record: delivers, or leaves the worker held and tells the user. */
  start(hold: ConversionHold): Promise<void> {
    if (hold.ended) return Promise.resolve();
    if (this.isGone(hold)) {
      this.end(hold);
      return Promise.resolve();
    }
    hold.armed = true;
    return this.requestRead(hold);
  }

  /** End without delivery; the rows stay for the next flush. */
  end(hold: ConversionHold): void {
    if (hold.ended) return;
    hold.ended = true;
    clearTimeout(hold.quietTimer);
    hold.wake?.();
    hold.worker.postInjectionOutputWaiters.delete(hold.onOutput);
    const key = keyOf(hold.sessionId, hold.workerId);
    if (this.holds.get(key) === hold) this.holds.delete(key);
    this.undelivered.add(key);
  }

  /**
   * The worker was deleted, or is no longer one that is ever held: end its hold
   * and withdraw its open todo.
   */
  async forget(sessionId: string, workerId: string): Promise<void> {
    const key = keyOf(sessionId, workerId);
    this.dropMark(key);
    const hold = this.holds.get(key);
    if (hold) this.end(hold);
    this.undelivered.delete(key);
    await this.writeTodo(sessionId, workerId, async (todos) => {
      for (const { id } of await this.openTodos(todos, sessionId, workerId)) {
        await todos.withdrawOpenById(id);
        emitTodosUpdated(this.deps.broadcast, sessionId);
      }
    });
  }

  /** The session was deleted: drop what is remembered about its workers. */
  forgetSession(sessionId: string): void {
    for (const key of this.restarting.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.dropMark(key);
    }
    for (const key of this.undelivered) {
      if (key.startsWith(`${sessionId}:`)) this.undelivered.delete(key);
    }
  }

  /** Server shutdown. No hold is opened afterwards. */
  dispose(): void {
    this.disposed = true;
    for (const key of [...this.restarting.keys()]) this.dropMark(key);
    for (const hold of [...this.holds.values()]) this.end(hold);
    this.undelivered.clear();
  }

  /** Run the store of something that arrived for a held or restarting worker, so that a release cannot pass it by. */
  async storeWhileHeld<T>(sessionId: string, workerId: string, store: () => Promise<T>): Promise<T> {
    const key = keyOf(sessionId, workerId);
    const trackers: StoreTracker[] = [this.holds.get(key), this.restarting.get(key)].filter(
      (tracker) => tracker !== undefined,
    );
    const stored = store();
    for (const tracker of trackers) {
      tracker.stored += 1;
      tracker.pending.add(stored);
    }
    try {
      return await stored;
    } finally {
      for (const tracker of trackers) tracker.pending.delete(stored);
    }
  }

  private create(sessionId: string, worker: InternalAgentWorker, times: FlushTimes): ConversionHold | null {
    if (this.disposed) return null;
    const key = keyOf(sessionId, worker.id);
    const existing = this.holds.get(key);
    if (existing?.worker === worker) return existing;
    if (existing) this.end(existing);

    const hold: ConversionHold = {
      sessionId,
      workerId: worker.id,
      worker,
      times,
      ended: false,
      armed: false,
      reading: null,
      queued: false,
      quietTimer: undefined,
      wake: null,
      pending: new Set(),
      stored: 0,
      typed: new Set(),
      configDir: undefined,
      warnedFailure: null,
      // Called on every output chunk after the command was typed, and when the PTY goes away.
      onOutput: () => {
        if (hold.ended) return;
        if (!hold.worker.pty) {
          this.end(hold);
          return;
        }
        if (!hold.armed) return;
        clearTimeout(hold.quietTimer);
        hold.quietTimer = setTimeout(() => void this.requestRead(hold), this.deps.quietMs ?? QUIET_MS);
      },
    };
    this.holds.set(key, hold);
    worker.postInjectionOutputWaiters.add(hold.onOutput);
    return hold;
  }

  private isGone(hold: ConversionHold): boolean {
    return !hold.worker.pty || this.deps.getSession(hold.sessionId)?.workers.get(hold.workerId) !== hold.worker;
  }

  /** One look at a time; a look asked for during one runs once after it. */
  private requestRead(hold: ConversionHold): Promise<void> {
    if (hold.ended) return Promise.resolve();
    if (hold.reading) {
      hold.queued = true;
      return hold.reading;
    }
    hold.reading = (async () => {
      try {
        do {
          hold.queued = false;
          await this.evaluate(hold);
        } while (hold.queued && !hold.ended);
      } catch (err) {
        logger.error({ sessionId: hold.sessionId, workerId: hold.workerId, err }, 'Failed to release a held message');
      } finally {
        hold.reading = null;
      }
    })();
    return hold.reading;
  }

  private async evaluate(hold: ConversionHold): Promise<void> {
    const look = await this.lookAtCli(hold);
    if (hold.ended) return;
    if (this.isGone(hold)) {
      this.end(hold);
      return;
    }
    if (look !== 'started') {
      await this.tellUser(hold, look === 'waiting' ? null : look);
      return;
    }
    // Should the release not finish, the todo must not go on reporting an earlier failed read.
    await this.writeTodo(hold.sessionId, hold.workerId, async (todos) => {
      await this.updateOpenTodo(todos, hold, null);
    });
    await this.release(hold);
  }

  private async lookAtCli(hold: ConversionHold): Promise<Look> {
    const { sessionId, workerId } = hold;
    const failed = (kind: ReadFailure): ReadFailure => {
      if (kind !== hold.warnedFailure) {
        hold.warnedFailure = kind;
        logger.warn({ sessionId, workerId, kind }, "Could not read the CLI's state; holding the message");
      }
      return kind;
    };
    try {
      const session = this.deps.getSession(sessionId);
      const ptyPid = hold.worker.pty?.pid;
      if (!session || ptyPid === undefined) return 'waiting';
      const username = await this.deps.resolveSpawnUsername(session.createdBy);
      if (hold.configDir === undefined) {
        const result = await (this.deps.readConfigDir ?? readAgentWorkerConfigDir)({
          spawnPty: this.deps.spawnPty,
          sessionId,
          username,
          cwd: session.locationPath,
          repositoryEnvVars: await this.deps.getRepositoryEnvVars(sessionId),
          // `expandTemplate` yields no variables for any command.
          templateEnv: {},
          timeoutMs: CONFIG_DIR_TIMEOUT_MS,
        });
        if (!result.ok) return failed(result.reason === TIMED_OUT ? 'timeout' : 'error');
        hold.configDir = result.dir;
      }
      if (hold.ended) return 'waiting';
      const record = await (this.deps.readLive ?? readClaudeConversationRecord)({
        username,
        ptyPid,
        cwd: session.locationPath,
        configDir: hold.configDir,
        timeoutMs: RECORD_READ_TIMEOUT_MS,
        shouldWarn: (reason) => recordFailure(reason) !== hold.warnedFailure,
      });
      switch (record.kind) {
        case 'live':
          return 'started';
        case 'none':
          if (record.unreadable === undefined) return 'waiting';
          return failed(recordFailure(record.unreadable));
        case 'refused':
        case 'elsewhere':
          return 'waiting';
        default: {
          record satisfies never;
          return failed('error');
        }
      }
    } catch {
      return failed('error');
    }
  }

  /**
   * Type what is stored for the worker, until nothing is left and no store is in
   * flight; then end the hold in the same tick. A failure keeps the hold and the
   * rows, and the next output tries again.
   */
  private async release(hold: ConversionHold): Promise<void> {
    for (;;) {
      if (hold.ended) return;
      if (this.isGone(hold)) {
        this.end(hold);
        return;
      }
      if (this.deps.isPausing(hold.sessionId)) return;
      const storedBefore = hold.stored;
      const rows = (await this.deps.repository.listBySession(hold.sessionId)).filter(
        (row) => row.workerId === hold.workerId,
      );
      if (hold.ended) return;
      if (rows.length === 0) {
        if (hold.pending.size === 0 && hold.stored === storedBefore) {
          this.end(hold);
          this.undelivered.delete(keyOf(hold.sessionId, hold.workerId));
          await this.resolveTodo(hold.sessionId, hold.workerId);
          return;
        }
        await Promise.allSettled([...hold.pending]);
        continue;
      }
      if (!(await this.type(hold, rows))) return;
      if (!hold.ended) await this.pause(hold);
    }
  }

  /** Wait out the delayed Enter of what was just typed; `target.wake` ends the wait early. */
  private pause(target: { wake: (() => void) | null }): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        target.wake = null;
        resolve();
      };
      const timer = setTimeout(finish, this.deps.submitSettleMs ?? SUBMIT_SETTLE_MS);
      target.wake = finish;
    });
  }

  /** Write one digest of `rows`, then delete them. False when it was not written. */
  private async type(hold: ConversionHold, rows: DeferredWorkerNotificationRecord[]): Promise<boolean> {
    const { sessionId, workerId } = hold;
    const session = this.deps.getSession(sessionId);
    if (!session) return false;
    const entries: PausedDigestEntry[] = [];
    const untyped = rows.filter((row) => !hold.typed.has(row.id));
    for (const row of untyped) {
      const entry = toPausedDigestEntry(row);
      if (entry) entries.push({ ...entry, pinned: isConversionEntry(entry) });
      else logger.warn({ sessionId, rowId: row.id, workerId, kind: row.kind }, 'Skipping a corrupt deferred notification; deleting it');
    }

    if (entries.length > 0) {
      const header = {
        pausedAt: hold.times.pausedAt ?? untyped[0].createdAt,
        resumedAt: hold.times.resumedAt,
        held: true,
      };
      const resolver = this.deps.getPathResolver(session);
      const readMorePath = path.join(resolver.getDeferredDir(), `${new Date().toISOString()}-${workerId}.md`);
      await writeFileInTrustedDir(resolver.getTrustedRoot(), readMorePath, composeDeferredReadMore(entries, header));
      const digest = composePausedDigest(entries, { ...header, path: readMorePath, maxEntries: 50, maxChars: 6000 });
      // The write below is synchronous, so nothing can change between this check and it.
      if (hold.ended || this.isGone(hold) || this.deps.isPausing(sessionId)) return false;
      const { written } = writePtyNotification({
        ...digest!,
        writeInput: (data) => this.deps.writeInput(sessionId, workerId, data),
      } as WritePtyNotificationParams);
      if (!written) {
        logger.warn({ sessionId, workerId }, 'Failed to type a held message: the worker PTY is not active');
        return false;
      }
      logger.info({ sessionId, workerId, count: entries.length, path: readMorePath }, 'Delivered held notifications');
    }
    for (const row of untyped) hold.typed.add(row.id);
    await this.deps.repository.deleteByIds(rows.map((row) => row.id));
    return true;
  }

  private writeTodo(sessionId: string, workerId: string, write: (todos: TodoRepository) => Promise<void>): Promise<void> {
    const todos = this.deps.todoRepository;
    if (!todos) return Promise.resolve();
    const key = keyOf(sessionId, workerId);
    const next = (this.todoWrites.get(key) ?? Promise.resolve())
      .then(() => write(todos))
      .catch((err: unknown) => {
        logger.error({ sessionId, workerId, err }, 'Failed to write the held-message todo');
      })
      .finally(() => {
        if (this.todoWrites.get(key) === next) this.todoWrites.delete(key);
      });
    this.todoWrites.set(key, next);
    return next;
  }

  private async openTodos(todos: TodoRepository, sessionId: string, workerId: string): Promise<Todo[]> {
    const prefix = todoIdPrefix(sessionId, workerId);
    const open = await todos.list({ status: 'open', sessionId });
    return open.filter((todo) => todo.id.startsWith(prefix));
  }

  /** Bring the worker's open todo in line with the latest read. False when it has none. */
  private async updateOpenTodo(todos: TodoRepository, hold: ConversionHold, failure: ReadFailure | null): Promise<boolean> {
    const [todo] = await this.openTodos(todos, hold.sessionId, hold.workerId);
    if (!todo) return false;
    const session = this.deps.getSession(hold.sessionId);
    if (!session) return true;
    const body = todoBody(await this.deps.resolveSpawnUsername(session.createdBy), failure);
    if (todo.body !== body) {
      await todos.update(todo.id, { body });
      emitTodosUpdated(this.deps.broadcast, hold.sessionId);
    }
    return true;
  }

  private tellUser(hold: ConversionHold, failure: ReadFailure | null): Promise<void> {
    return this.writeTodo(hold.sessionId, hold.workerId, async (todos) => {
      if (await this.updateOpenTodo(todos, hold, failure)) return;
      // Nothing stored for this worker: there is no message to tell the user about.
      const rows = await this.deps.repository.listBySession(hold.sessionId);
      if (!rows.some((row) => row.workerId === hold.workerId)) return;
      const session = this.deps.getSession(hold.sessionId);
      const userId = session?.initiatedBy ?? session?.createdBy;
      if (!session || !userId) return;
      const account = await this.deps.resolveSpawnUsername(session.createdBy);
      if (hold.ended) return;
      await todos.create({
        id: `${todoIdPrefix(hold.sessionId, hold.workerId)}${randomUUID()}`,
        kind: 'action',
        scope: 'session',
        title: TODO_TITLE,
        body: todoBody(account, failure),
        sessionId: hold.sessionId,
        createdBy: { userId },
        assigneeUserId: null,
      });
      emitTodosUpdated(this.deps.broadcast, hold.sessionId);
    });
  }

  private resolveTodo(sessionId: string, workerId: string): Promise<void> {
    return this.writeTodo(sessionId, workerId, async (todos) => {
      for (const { id } of await this.openTodos(todos, sessionId, workerId)) {
        await todos.resolve(id, { text: 'the message was delivered', resolvedByUserId: null });
        emitTodosUpdated(this.deps.broadcast, sessionId);
      }
    });
  }
}
