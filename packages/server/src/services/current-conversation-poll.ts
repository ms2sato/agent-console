/**
 * Asks, while terminal agent workers run, which conversation each is in. A
 * worker is due after a person typed into it. One worker is asked at a time,
 * and what is remembered about a worker is kept on the worker object.
 */

import { createLogger } from '../lib/logger.js';
import type { CurrentConversation } from './agents/current-conversation.js';
import type { InternalAgentWorker, InternalWorker } from './worker-types.js';

const logger = createLogger('current-conversation-poll');

export const CURRENT_CONVERSATION_POLL_INTERVAL_MS = 60_000;

/** A person's input this long before a read, or less, leaves the worker due: the CLI may not have acted on it yet. */
const UNSETTLED_INPUT_MS = 5_000;

/** `refused` or `unreadable` answers in a row, with no new input, after which a worker is no longer due. */
const MAX_FAILED_READS = 3;

/** Runs `tick` every `intervalMs` until the returned function is called. */
export type StartCurrentConversationPoll = (tick: () => Promise<void>, intervalMs: number) => () => void;

const startIntervalTimer: StartCurrentConversationPoll = (tick, intervalMs) => {
  const handle = setInterval(() => void tick(), intervalMs);
  // A process that never disposes its manager, a script for one, can still end.
  handle.unref();
  return () => clearInterval(handle);
};

export interface CurrentConversationPollDeps<S extends { id: string; workers: Map<string, InternalWorker> }> {
  sessions: () => Iterable<S>;
  /** Whether the worker may be asked now. */
  mayRead: (session: S, worker: InternalAgentWorker) => boolean;
  /** Whether a failed save may be repeated now: it needs no terminal. */
  maySave: (session: S, worker: InternalAgentWorker) => boolean;
  /** Ask and apply the answer; null when the answer was dropped. Never rejects. */
  read: (
    session: S,
    worker: InternalAgentWorker,
    shouldWarn: (reason: string) => boolean,
  ) => Promise<CurrentConversation | null>;
  /** Save again an id that could not be saved. Never rejects. */
  save: (session: S, worker: InternalAgentWorker) => Promise<void>;
  intervalMs?: number;
  startTimer?: StartCurrentConversationPoll;
}

export class CurrentConversationPoll<S extends { id: string; workers: Map<string, InternalWorker> }> {
  private stopTimer: (() => void) | null = null;
  private running = false;

  constructor(private readonly deps: CurrentConversationPollDeps<S>) {}

  start(): void {
    if (this.stopTimer) return;
    const start = this.deps.startTimer ?? startIntervalTimer;
    this.stopTimer = start(() => this.tick(), this.deps.intervalMs ?? CURRENT_CONVERSATION_POLL_INTERVAL_MS);
  }

  /** Stops the timer. What a tick in progress may still ask is `mayRead`'s to say. */
  stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const session of [...this.deps.sessions()]) {
        for (const worker of [...session.workers.values()]) {
          if (worker.type !== 'agent') continue;
          if (worker.conversationPoll?.unsaved && this.deps.maySave(session, worker)) {
            await this.deps.save(session, worker);
          }
          if (isDue(worker) && this.deps.mayRead(session, worker)) await this.readWorker(session, worker);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async readWorker(session: S, worker: InternalAgentWorker): Promise<void> {
    const state = (worker.conversationPoll ??= { warned: new Set<string>() });
    const readFrom = Date.now() - UNSETTLED_INPUT_MS;
    const inputAt = worker.lastHumanInputAt!;
    const answer = await this.deps.read(session, worker, (reason) => {
      if (state.warned.has(reason)) return false;
      state.warned.add(reason);
      return true;
    });
    if (!answer) return;

    if (answer.kind === 'known' || answer.reason !== 'unreadable') state.warned.clear();
    const unknownReason = answer.kind === 'unknown' ? answer.reason : undefined;
    if (unknownReason && unknownReason !== 'unsupported' && unknownReason !== state.unknownReason) {
      logger.info(
        { sessionId: session.id, workerId: worker.id, reason: unknownReason },
        'The current conversation is unknown',
      );
    }
    state.unknownReason = unknownReason;
    if (unknownReason !== 'refused' && unknownReason !== 'unreadable') {
      state.failures = undefined;
      state.readFrom = readFrom;
      return;
    }
    const count = (state.failures?.inputAt === inputAt ? state.failures.count : 0) + 1;
    state.failures = { count, inputAt };
    if (count >= MAX_FAILED_READS) state.readFrom = readFrom;
  }
}

function isDue(worker: InternalAgentWorker): boolean {
  const { lastHumanInputAt, conversationPoll } = worker;
  if (lastHumanInputAt === null) return false;
  return conversationPoll?.readFrom === undefined || lastHumanInputAt >= conversationPoll.readFrom;
}
