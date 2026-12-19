/**
 * Delivers a conversion message to a worker through the same seam as a message
 * sent between sessions: a message file plus a notification. For a paused
 * session (`queueConversionMessage`) the notification is deferred, and the
 * resume delivers it in its digest once the worker is ready (an embedded worker
 * is started by that delivery); it survives a server restart.
 * `sendConversionMessage` also reaches a running session. A delivery that fails
 * is not retried.
 *
 * The caller may give up on the write before it finishes: after `discard`,
 * no later step publishes anything, and what was already stored is removed.
 * The message file stays only while an entry points at it.
 */

import type { SessionManager } from './session-manager.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import type { InterSessionMessageService } from './inter-session-message-service.js';

export interface ConversionMessageQueueDeps {
  resolvePausedMessageTarget: SessionManager['resolvePausedMessageTarget'];
  sendMessage: InterSessionMessageService['sendMessage'];
  deliverWorkerNotification: SessionManager['deliverWorkerNotification'];
  discardDeferredNotifications: SessionManager['discardDeferredNotifications'];
  /** Remove one message file; a file that is not there is not an error. */
  removeMessageFile: (path: string) => Promise<void>;
}

export interface ConversionMessageSenderDeps extends ConversionMessageQueueDeps {
  /** The data path resolver of a running session, or null when it is not running. */
  getLiveResolver: (sessionId: string) => SessionDataPathResolver | null;
}

/** How one message reaches its worker. */
interface Delivery {
  /** Rejects when the session cannot take the message. */
  resolveResolver: () => Promise<SessionDataPathResolver>;
  /** Keeping the message for a later resume counts as not delivered. */
  requireRunning?: boolean;
  /**
   * Attempt a live delivery once and record nothing: the conversion holds and retries this message
   * itself, so the notification outbox must not keep a second copy. Has no effect on a paused session.
   */
  immediateOnly?: true;
  onHandOff?: () => void;
  /** Called once a PTY worker's Enter for this message has been written. */
  onSubmitted?: () => void;
}

/** The sender named on the message; not a session, so there is nothing to reply to. */
export const SENDER = 'session-conversion';

export interface QueuedConversionMessage {
  /** Settles when the message is stored; rejects when it could not be, or was discarded first. */
  stored: Promise<void>;
  /** Withdraw the message, whether or not it has been stored yet. */
  discard: () => Promise<void>;
}

/** Store a message for a worker of a PAUSED session. */
export function queueConversionMessage(
  deps: ConversionMessageQueueDeps,
  sessionId: string,
  workerId: string,
  content: string,
): QueuedConversionMessage {
  return deliver(deps, sessionId, workerId, content, {
    resolveResolver: async () => {
      const target = await deps.resolvePausedMessageTarget(sessionId);
      // A live session would take the message now, ahead of the resume it belongs to.
      if (!target) throw new Error('the session is not paused');
      return target.resolver;
    },
  });
}

/**
 * Send a message to a worker now. A paused session keeps it for its resume,
 * unless `requireRunning`, which counts that as a failure.
 */
export function sendConversionMessage(
  deps: ConversionMessageSenderDeps,
  sessionId: string,
  workerId: string,
  content: string,
  options: { requireRunning: boolean; onHandOff?: () => void; onSubmitted?: () => void },
): QueuedConversionMessage {
  return deliver(deps, sessionId, workerId, content, {
    ...options,
    immediateOnly: true,
    resolveResolver: async () => {
      const resolver = deps.getLiveResolver(sessionId) ?? (await deps.resolvePausedMessageTarget(sessionId))?.resolver;
      if (!resolver) throw new Error('the session cannot receive messages');
      return resolver;
    },
  });
}

function deliver(
  deps: ConversionMessageQueueDeps,
  sessionId: string,
  workerId: string,
  content: string,
  delivery: Delivery,
): QueuedConversionMessage {
  let discarded = false;
  let messagePath: string | null = null;
  const remove = async (): Promise<void> => {
    if (messagePath === null) return;
    await deps.discardDeferredNotifications(sessionId, messagePath);
    await deps.removeMessageFile(messagePath);
  };
  const assertWanted = () => {
    if (discarded) throw new Error('the message was discarded before it was stored');
  };

  const store = async (): Promise<void> => {
    const resolver = await delivery.resolveResolver();
    assertWanted();

    const { path } = await deps.sendMessage({
      toSessionId: sessionId,
      toWorkerId: workerId,
      fromSessionId: SENDER,
      content,
      resolver,
    });
    messagePath = path;
    // Discarded while the file was being written: there is no entry yet, only the file.
    if (discarded) await deps.removeMessageFile(path);
    assertWanted();
    delivery.onHandOff?.();
    const result = await deps.deliverWorkerNotification(
      sessionId,
      workerId,
      {
        kind: 'internal-message',
        tag: 'internal:message',
        fields: {
          source: 'system',
          from: SENDER,
          summary: 'About the conversion of this session to a shared session. Read the file at path.',
          path,
        },
        intent: 'triage',
      },
      // The file identifies this entry, so that it can be removed again.
      { sourceId: path, onSubmitted: delivery.onSubmitted, ...(delivery.immediateOnly ? { immediateOnly: true as const } : {}) },
    );
    if (!result.ok) {
      await deps.removeMessageFile(path);
      throw new Error(result.error);
    }
    if (delivery.requireRunning && result.deferred) {
      await remove();
      throw new Error('the session is not running');
    }
    // Discarded while this was being stored: what `discard` removed may not have been there yet.
    if (discarded) await remove();
  };

  return {
    stored: store(),
    discard: () => {
      discarded = true;
      return remove();
    },
  };
}
