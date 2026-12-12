/**
 * Delivers a message to an agent worker at most once, as an ordinary follow-up
 * input, once the worker can take it.
 *
 * A terminal agent gets it pasted into its PTY when its TUI is ready; an
 * embedded agent gets it as a user message. A worker that is not running keeps
 * the message, IN MEMORY ONLY (it is lost on a server restart), until
 * `onWorkerActivated` reports its next activation.
 */

import { createLogger } from '../lib/logger.js';

const logger = createLogger('one-time-worker-message');

export interface OneTimeWorkerMessageDeps {
  /** The live worker, or undefined when the session is not running or has no such worker. */
  getWorker: (sessionId: string, workerId: string) => { type: string; hasPty: boolean } | undefined;
  /** An object whose identity changes when the session is paused and resumed. */
  getLiveSession: (sessionId: string) => object | undefined;
  isPausing: (sessionId: string) => boolean;
  waitForWorkerReady: (sessionId: string, workerId: string) => Promise<void>;
  /** Paste as submitted input; false when the PTY did not take it. */
  injectPtyMessage: (sessionId: string, workerId: string, content: string) => boolean;
  activateEmbeddedWorker: (sessionId: string, workerId: string) => Promise<void>;
  /** The ordinary send-to-worker path; throws when the worker does not take it. */
  sendEmbeddedMessage: (sessionId: string, workerId: string, content: string) => Promise<void>;
}

export class OneTimeWorkerMessageDelivery {
  private readonly pending = new Map<string, string>();

  constructor(private readonly deps: OneTimeWorkerMessageDeps) {}

  /**
   * Resolves true when the worker is running and the delivery is under way (it
   * does NOT wait for the worker to be ready), false when the message is held
   * for the worker's next activation.
   */
  async deliver(sessionId: string, workerId: string, content: string): Promise<boolean> {
    this.pending.set(key(sessionId, workerId), content);
    return this.attempt(sessionId, workerId);
  }

  /** Call after a worker's PTY or subprocess has started. */
  async onWorkerActivated(sessionId: string, workerId: string): Promise<void> {
    if (this.pending.has(key(sessionId, workerId))) await this.attempt(sessionId, workerId);
  }

  private async attempt(sessionId: string, workerId: string): Promise<boolean> {
    const entry = key(sessionId, workerId);
    const content = this.pending.get(entry);
    const worker = this.deps.getWorker(sessionId, workerId);
    if (content === undefined || !worker) return false;
    if (worker.type === 'agent' && !worker.hasPty) return false;
    // Taken before the first await, so that no second caller can send it too.
    this.pending.delete(entry);
    const keep = (): void => {
      this.pending.set(entry, content);
    };

    if (worker.type === 'embedded-agent') {
      try {
        await this.deps.activateEmbeddedWorker(sessionId, workerId);
      } catch (err) {
        logger.warn({ sessionId, workerId, err }, 'The worker did not start; holding its message');
        keep();
        return false;
      }
      void this.deps.sendEmbeddedMessage(sessionId, workerId, content).catch((err: unknown) => {
        logger.warn({ sessionId, workerId, err }, 'Could not send the message; holding it');
        keep();
      });
      return true;
    }

    const live = this.deps.getLiveSession(sessionId);
    void this.deps
      .waitForWorkerReady(sessionId, workerId)
      .then(() => {
        // A pause (or a pause and resume) while waiting: that session is gone.
        const stale = this.deps.isPausing(sessionId) || this.deps.getLiveSession(sessionId) !== live;
        if (stale || !this.deps.injectPtyMessage(sessionId, workerId, content)) keep();
      })
      .catch((err: unknown) => {
        logger.warn({ sessionId, workerId, err }, 'Could not send the message; holding it');
        keep();
      });
    return true;
  }
}

function key(sessionId: string, workerId: string): string {
  return `${sessionId}/${workerId}`;
}
