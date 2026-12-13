/**
 * Stores a conversion message for a worker of a paused session, through the
 * same seam as a message sent to a paused session: a message file plus a
 * deferred notification, which the resume delivers in its digest once the
 * worker is ready (an embedded worker is started by that delivery). It survives
 * a server restart. A delivery that fails is not retried.
 *
 * The caller may give up on the write before it finishes: after `discard`,
 * no later step publishes anything, and what was already stored is removed.
 * The message file stays only while an entry points at it.
 */

import type { SessionManager } from './session-manager.js';
import type { InterSessionMessageService } from './inter-session-message-service.js';

export interface ConversionMessageQueueDeps {
  resolvePausedMessageTarget: SessionManager['resolvePausedMessageTarget'];
  sendMessage: InterSessionMessageService['sendMessage'];
  deliverWorkerNotification: SessionManager['deliverWorkerNotification'];
  discardDeferredNotifications: SessionManager['discardDeferredNotifications'];
  /** Remove one message file; a file that is not there is not an error. */
  removeMessageFile: (path: string) => Promise<void>;
}

/** The sender named on the message; not a session, so there is nothing to reply to. */
export const SENDER = 'session-conversion';

export interface QueuedConversionMessage {
  /** Settles when the message is stored; rejects when it could not be, or was discarded first. */
  stored: Promise<void>;
  /** Withdraw the message, whether or not it has been stored yet. */
  discard: () => Promise<void>;
}

export function queueConversionMessage(
  deps: ConversionMessageQueueDeps,
  sessionId: string,
  workerId: string,
  content: string,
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
    const target = await deps.resolvePausedMessageTarget(sessionId);
    // A live session would take the message now, ahead of the resume it belongs to.
    if (!target) throw new Error('the session is not paused');
    assertWanted();

    const { path } = await deps.sendMessage({
      toSessionId: sessionId,
      toWorkerId: workerId,
      fromSessionId: SENDER,
      content,
      resolver: target.resolver,
    });
    messagePath = path;
    // Discarded while the file was being written: there is no entry yet, only the file.
    if (discarded) await deps.removeMessageFile(path);
    assertWanted();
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
      { sourceId: path },
    );
    if (!result.ok) {
      await deps.removeMessageFile(path);
      throw new Error(result.error);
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
