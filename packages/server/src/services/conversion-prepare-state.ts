/**
 * The in-memory state of the prepare step before a conversion to a shared
 * session: one entry per session, lost on a server restart. Spec:
 * docs/design/shared-orchestrator-session.md, "Preparing".
 *
 * An entry is created unpublished, and becomes visible (on the session and to
 * `has`) only once the prepare message was delivered.
 *
 * Whether the worker has replied is decided by its kind: a terminal agent by
 * its output (see `terminal-reply-watch.ts`), an embedded agent by its
 * state-change events.
 */

import type { AgentActivityState, PrepareForConversion } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { TERMINAL_REPLY_QUIET_MS, watchTerminalReply, type TerminalReplySource } from './terminal-reply-watch.js';

const logger = createLogger('conversion-prepare-state');

export interface ConversionPrepareStateDeps {
  countWakeups: (sessionId: string) => number;
  /** `run_process` processes of the session that are running or being started. */
  countProcesses: (sessionId: string) => number;
  /** Send the session, as it is now, to every client. */
  broadcastSession: (sessionId: string) => Promise<void>;
  /** The worker when it is a terminal agent worker of the session, else null. */
  findTerminalWorker: (sessionId: string, workerId: string) => TerminalReplySource | null;
  now?: () => Date;
  terminalQuietMs?: number;
}

interface Entry {
  startedAt: string;
  workerId: string;
  terminal: boolean;
  /** Embedded: the prepare message was handed to delivery; no earlier event counts. */
  handedOff: boolean;
  /** Embedded: a state other than `idle` was reported since the hand-off. */
  sawActiveSincePrompt: boolean;
  /** The worker has replied; stays so until the entry is removed. */
  replied: boolean;
  /** Terminal: stops the watch of the output; null when none is running. */
  stopWatch: (() => void) | null;
  /** The wire value last broadcast; null while the entry is not published. */
  published: string | null;
}

export class ConversionPrepareState {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deps: ConversionPrepareStateDeps) {}

  /** Create an entry nobody sees yet. */
  begin(sessionId: string, workerId: string): void {
    this.entries.set(sessionId, {
      startedAt: (this.deps.now ?? (() => new Date()))().toISOString(),
      workerId,
      terminal: this.deps.findTerminalWorker(sessionId, workerId) !== null,
      handedOff: false,
      sawActiveSincePrompt: false,
      replied: false,
      stopWatch: null,
      published: null,
    });
  }

  /** From now on, state-change events of the worker count. */
  markHandedOff(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) entry.handedOff = true;
  }

  /**
   * For one delivery to the entry's worker: the function to call when that
   * delivery's Enter has been written to the terminal. It does nothing once
   * the entry it was made for is gone.
   */
  submitListener(sessionId: string): () => void {
    const entry = this.entries.get(sessionId);
    return () => {
      if (!entry || this.entries.get(sessionId) !== entry) return;
      if (!entry.terminal || entry.replied || entry.stopWatch) return;
      const worker = this.deps.findTerminalWorker(sessionId, entry.workerId);
      if (!worker?.pty) return;
      entry.stopWatch = watchTerminalReply(worker, this.deps.terminalQuietMs ?? TERMINAL_REPLY_QUIET_MS, {
        onReplied: () => {
          entry.stopWatch = null;
          entry.replied = true;
          this.broadcastIfChanged(sessionId);
        },
        onGone: () => {
          entry.stopWatch = null;
        },
      });
    };
  }

  publish(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.published = JSON.stringify(this.toWire(sessionId, entry));
    this.broadcast(sessionId);
  }

  /** Whether a published entry exists, so the agent has been asked to prepare. */
  has(sessionId: string): boolean {
    return this.recipient(sessionId) !== null;
  }

  /** The worker of the published entry, or null when there is none. */
  recipient(sessionId: string): string | null {
    const entry = this.entries.get(sessionId);
    return entry && entry.published !== null ? entry.workerId : null;
  }

  /** The value of the session's `prepareForConversion`. The counts are read now. */
  read(sessionId: string): PrepareForConversion | null {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.published === null) return null;
    return this.toWire(sessionId, entry);
  }

  /** Remove the entry, telling clients when they had seen it. Returns what was removed. */
  remove(sessionId: string): { workerId: string } | null {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    this.discard(sessionId, entry);
    if (entry.published !== null) this.broadcast(sessionId);
    return { workerId: entry.workerId };
  }

  /** Remove the entry of a session that no longer exists: nothing to broadcast. */
  forget(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) this.discard(sessionId, entry);
  }

  /** Stop every watch and drop every entry, telling no client: the server is shutting down. */
  dispose(): void {
    for (const [sessionId, entry] of this.entries) this.discard(sessionId, entry);
  }

  /**
   * A state-change event of a worker, counted for an embedded agent only. Only
   * events count: the worker is taken to have worked on the prepare message
   * when, after the hand-off, it reports a state other than `idle` and only
   * then `idle`.
   */
  onActivity(sessionId: string, workerId: string, state: AgentActivityState): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.terminal || entry.workerId !== workerId || !entry.handedOff) return;
    if (state !== 'idle') {
      entry.sawActiveSincePrompt = true;
    } else if (entry.sawActiveSincePrompt) {
      entry.replied = true;
      this.broadcastIfChanged(sessionId);
    }
  }

  /** The session's wakeup or process count may have changed. */
  onCountsChanged(sessionId: string): void {
    this.broadcastIfChanged(sessionId);
  }

  private discard(sessionId: string, entry: Entry): void {
    entry.stopWatch?.();
    entry.stopWatch = null;
    this.entries.delete(sessionId);
  }

  private broadcastIfChanged(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.published === null) return;
    const next = JSON.stringify(this.toWire(sessionId, entry));
    if (next === entry.published) return;
    entry.published = next;
    this.broadcast(sessionId);
  }

  private toWire(sessionId: string, entry: Entry): PrepareForConversion {
    const wakeupCount = this.deps.countWakeups(sessionId);
    const runProcessCount = this.deps.countProcesses(sessionId);
    return {
      startedAt: entry.startedAt,
      workerId: entry.workerId,
      wakeupCount,
      runProcessCount,
      ready: entry.replied && wakeupCount === 0 && runProcessCount === 0,
    };
  }

  private broadcast(sessionId: string): void {
    void this.deps.broadcastSession(sessionId).catch((err: unknown) => {
      logger.warn({ sessionId, err }, 'Could not broadcast the prepare state of a session');
    });
  }
}
