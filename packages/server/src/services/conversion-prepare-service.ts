/**
 * Starts, repeats and cancels the prepare step before a conversion to a shared
 * session (`POST` / `DELETE /api/sessions/:id/convert-to-shared/prepare`, and
 * `POST .../prepare/remind`). Spec:
 * docs/design/shared-orchestrator-session.md, "Preparing".
 *
 * Each holds the session's lifecycle lock for its run, so that no resume,
 * conversion or deletion overtakes them. The reminder the server sends by itself
 * when the prepared worker comes back (`remindReturnedWorker`) takes none: it
 * can fall inside a resume or a conversion that holds it.
 *
 * Nothing is sent to a worker that would store it instead of typing it.
 */

import type { PrepareForConversionResponse } from '@agent-console/shared';
import type { ConversionPrepareState } from './conversion-prepare-state.js';
import type { ConversionTrustHolds } from './conversion-trust-hold.js';
import type { QueuedConversionMessage } from './conversion-message-queue.js';
import type { ConversionCaller, SessionOwnershipConversionService } from './session-ownership-conversion-service.js';
import {
  CONVERSION_CANCELLED_MESSAGE,
  CONVERSION_PREPARE_MESSAGE,
  CONVERSION_REMINDER_MESSAGE,
} from './conversion-prompts.js';
import { ConversionPrepareFailedError, SessionConversionConflictError, ValidationError } from '../lib/errors.js';
import { withinBound } from '../lib/within-bound.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('conversion-prepare');

const NOT_READY_REASON = 'the agent is not ready: answer the prompt in the terminal first';

/** The same bound as the conversion's own messages. */
const DELIVERY_TIMEOUT_MS = 60_000;

export interface ConversionPrepareServiceDeps {
  state: ConversionPrepareState;
  conversion: Pick<SessionOwnershipConversionService, 'checkPreparable' | 'authorizeOwner'>;
  isSessionLive: (sessionId: string) => boolean;
  holds: Pick<ConversionTrustHolds, 'storesNotifications'>;
  acquireLifecycleLock: (sessionId: string) => boolean;
  releaseLifecycleLock: (sessionId: string) => void;
  /**
   * Send a message to a worker. `onHandOff` is called just before the delivery
   * itself, and `onSubmitted` once a PTY worker's Enter for it has been
   * written. With `requireRunning`, a message that could only be kept for a
   * later resume counts as not delivered.
   */
  sendAgentMessage: (
    sessionId: string,
    workerId: string,
    content: string,
    options: { requireRunning: boolean; onHandOff?: () => void; onSubmitted?: () => void },
  ) => QueuedConversionMessage;
  timeouts?: { deliveryMs?: number };
}

/** A worker that came back, as it was when it did. */
export interface ReturnedWorker {
  /** Still the same worker with the same terminal. */
  isSame: () => boolean;
  /** A notification for it would be stored instead of typed. */
  isHeld: () => boolean;
}

export class ConversionPrepareService {
  private readonly preparing = new Map<string, Promise<PrepareForConversionResponse>>();

  constructor(private readonly deps: ConversionPrepareServiceDeps) {}

  async prepare(sessionId: string, caller: ConversionCaller): Promise<PrepareForConversionResponse> {
    // Refuse before asking for the lock, so that a refusal reads as itself.
    await this.deps.conversion.checkPreparable(sessionId, caller);

    // No await between this and registering the run: concurrent calls share it.
    const inFlight = this.preparing.get(sessionId);
    if (inFlight) return inFlight;
    this.lock(sessionId);
    const run = this.runPrepare(sessionId, caller).finally(() => {
      this.preparing.delete(sessionId);
      this.deps.releaseLifecycleLock(sessionId);
    });
    this.preparing.set(sessionId, run);
    return run;
  }

  /** Ask the agent of a prepare in progress to reply again. The entry is left as it is. */
  async remind(sessionId: string, caller: ConversionCaller): Promise<PrepareForConversionResponse> {
    await this.deps.conversion.authorizeOwner(sessionId, caller);
    this.lock(sessionId);
    try {
      const workerId = this.deps.state.recipient(sessionId);
      if (workerId === null) throw new ConversionPrepareFailedError('no prepare is in progress');
      // No await between this check and handing the text to the delivery.
      this.refuseIfStored(sessionId, workerId);
      try {
        await this.sendReminder(sessionId, workerId);
      } catch (err) {
        logger.error({ sessionId, workerId, err }, 'Could not remind the agent to reply to the prepare request');
        throw new ConversionPrepareFailedError(err instanceof Error ? err.message : 'unknown error', { cause: err });
      }
      return { prepareForConversion: this.deps.state.read(sessionId) };
    } finally {
      this.deps.releaseLifecycleLock(sessionId);
    }
  }

  /**
   * The server's own reminder to a worker that came back (resume or restart of
   * the same agent). Sent only while the entry still waits for that worker's
   * reply; a send that fails changes nothing. Never rejects.
   */
  async remindReturnedWorker(sessionId: string, workerId: string, worker: ReturnedWorker): Promise<void> {
    // No await between these checks and handing the text to the delivery.
    if (!this.deps.state.awaitsReply(sessionId, workerId) || !worker.isSame()) {
      logger.debug({ sessionId, workerId }, 'No reminder for a returned worker');
      return;
    }
    if (worker.isHeld()) {
      logger.warn({ sessionId, workerId, reason: 'held' }, 'Did not remind the returned agent to reply');
      return;
    }
    try {
      await this.sendReminder(sessionId, workerId);
    } catch (err) {
      const reason = worker.isHeld() ? 'held' : 'not delivered';
      logger.warn({ sessionId, workerId, reason, err }, 'Did not remind the returned agent to reply');
    }
  }

  async cancel(sessionId: string, caller: ConversionCaller): Promise<PrepareForConversionResponse> {
    await this.deps.conversion.authorizeOwner(sessionId, caller);
    this.lock(sessionId);
    try {
      const removed = this.deps.state.remove(sessionId);
      if (removed) {
        await this.send(sessionId, removed.workerId, CONVERSION_CANCELLED_MESSAGE, { requireRunning: false }).catch(
          (err: unknown) => {
            logger.error(
              { sessionId, workerId: removed.workerId, err },
              'Could not tell the agent that the conversion was cancelled',
            );
          },
        );
      }
      return { prepareForConversion: null };
    } finally {
      this.deps.releaseLifecycleLock(sessionId);
    }
  }

  private sendReminder(sessionId: string, workerId: string): Promise<void> {
    const handOff = this.deps.state.handOffListener(sessionId);
    return this.send(sessionId, workerId, CONVERSION_REMINDER_MESSAGE, {
      requireRunning: true,
      onHandOff: handOff,
      onSubmitted: this.deps.state.submitListener(sessionId),
      onFailed: handOff.withdraw,
    });
  }

  private refuseIfStored(sessionId: string, workerId: string): void {
    if (this.deps.holds.storesNotifications(sessionId, workerId)) {
      throw new ConversionPrepareFailedError(NOT_READY_REASON);
    }
  }

  private lock(sessionId: string): void {
    if (!this.deps.acquireLifecycleLock(sessionId)) {
      throw new SessionConversionConflictError(
        sessionId,
        'a resume, a conversion, a deletion or a prepare of this session is already in progress',
      );
    }
  }

  private async runPrepare(sessionId: string, caller: ConversionCaller): Promise<PrepareForConversionResponse> {
    const { state } = this.deps;
    // Again under the lock: a conversion may have completed since the first check.
    const { recipientWorkerId: workerId } = await this.deps.conversion.checkPreparable(sessionId, caller);
    if (!this.deps.isSessionLive(sessionId)) {
      throw new ValidationError('This session is paused; resume the session first');
    }
    if (workerId === null) return { prepareForConversion: null };
    if (state.has(sessionId)) return { prepareForConversion: state.read(sessionId) };
    // No await between this check and handing the text to the delivery.
    this.refuseIfStored(sessionId, workerId);

    state.begin(sessionId, workerId);
    try {
      await this.send(sessionId, workerId, CONVERSION_PREPARE_MESSAGE, {
        requireRunning: true,
        onHandOff: state.handOffListener(sessionId),
        onSubmitted: state.submitListener(sessionId),
      });
    } catch (err) {
      state.remove(sessionId);
      logger.error({ sessionId, workerId, err }, 'Could not ask the agent to prepare for a conversion');
      throw new ConversionPrepareFailedError(err instanceof Error ? err.message : 'unknown error', { cause: err });
    }
    state.publish(sessionId);
    return { prepareForConversion: state.read(sessionId) };
  }

  /** Rejects when the message could not be delivered in time, after withdrawing what was stored. */
  private async send(
    sessionId: string,
    workerId: string,
    content: string,
    options: { requireRunning: boolean; onHandOff?: () => void; onSubmitted?: () => void; onFailed?: () => void },
  ): Promise<void> {
    const { onFailed, ...delivery } = options;
    const deliveryMs = this.deps.timeouts?.deliveryMs ?? DELIVERY_TIMEOUT_MS;
    const message = this.deps.sendAgentMessage(sessionId, workerId, content, delivery);
    try {
      await withinBound(message.stored, deliveryMs);
    } catch (err) {
      // Before the discard, so that nothing reported meanwhile counts.
      onFailed?.();
      await withinBound(message.discard(), deliveryMs).catch((discardErr: unknown) => {
        logger.warn({ sessionId, err: discardErr }, 'Failed to discard an undelivered conversion message');
      });
      throw err;
    }
  }
}
