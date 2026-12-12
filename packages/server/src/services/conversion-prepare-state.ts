/**
 * The in-memory state of the prepare step before a conversion to a shared
 * session: one entry per session, lost on a server restart. Spec:
 * docs/design/shared-orchestrator-session.md, "Preparing".
 *
 * An entry is created unpublished, and becomes visible (on the session and to
 * `has`) only once the prepare message was delivered.
 */

import type { AgentActivityState, PrepareForConversion } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('conversion-prepare-state');

export interface ConversionPrepareStateDeps {
  countWakeups: (sessionId: string) => number;
  /** `run_process` processes of the session that are running or being started. */
  countProcesses: (sessionId: string) => number;
  /** Send the session, as it is now, to every client. */
  broadcastSession: (sessionId: string) => Promise<void>;
  now?: () => Date;
}

interface Entry {
  startedAt: string;
  workerId: string;
  /** The prepare message was handed to delivery; no earlier event counts. */
  handedOff: boolean;
  sawActiveSincePrompt: boolean;
  wentIdleSincePrompt: boolean;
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
      handedOff: false,
      sawActiveSincePrompt: false,
      wentIdleSincePrompt: false,
      published: null,
    });
  }

  /** From now on, state-change events of the worker count. */
  markHandedOff(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) entry.handedOff = true;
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
    this.entries.delete(sessionId);
    if (entry.published !== null) this.broadcast(sessionId);
    return { workerId: entry.workerId };
  }

  /** Remove the entry of a session that no longer exists: nothing to broadcast. */
  forget(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  /**
   * A state-change event of a worker. Only events count: the worker is taken to
   * have worked on the prepare message when, after the hand-off, it reports a
   * state other than `idle` and only then `idle`.
   */
  onActivity(sessionId: string, workerId: string, state: AgentActivityState): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.workerId !== workerId || !entry.handedOff) return;
    if (state !== 'idle') {
      entry.sawActiveSincePrompt = true;
    } else if (entry.sawActiveSincePrompt) {
      entry.wentIdleSincePrompt = true;
      this.broadcastIfChanged(sessionId);
    }
  }

  /** The session's wakeup or process count may have changed. */
  onCountsChanged(sessionId: string): void {
    this.broadcastIfChanged(sessionId);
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
      ready: entry.wentIdleSincePrompt && wakeupCount === 0 && runProcessCount === 0,
    };
  }

  private broadcast(sessionId: string): void {
    void this.deps.broadcastSession(sessionId).catch((err: unknown) => {
      logger.warn({ sessionId, err }, 'Could not broadcast the prepare state of a session');
    });
  }
}
