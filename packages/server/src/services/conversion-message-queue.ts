/**
 * Stores a conversion message for a worker of a paused session, through the
 * same seam as a message sent to a paused session: a message file plus a
 * deferred notification, which the resume delivers in its digest once the
 * worker is ready (an embedded worker is started by that delivery). It survives
 * a server restart. A delivery that fails is not retried.
 */

import type { SessionManager } from './session-manager.js';
import type { InterSessionMessageService } from './inter-session-message-service.js';

export interface ConversionMessageQueueDeps {
  resolvePausedMessageTarget: SessionManager['resolvePausedMessageTarget'];
  sendMessage: InterSessionMessageService['sendMessage'];
  deliverWorkerNotification: SessionManager['deliverWorkerNotification'];
  discardDeferredNotifications: SessionManager['discardDeferredNotifications'];
}

/** The sender named on the message; not a session, so there is nothing to reply to. */
const SENDER = 'session-conversion';

export async function queueConversionMessage(
  deps: ConversionMessageQueueDeps,
  sessionId: string,
  workerId: string,
  content: string,
): Promise<{ discard: () => Promise<void> }> {
  const target = await deps.resolvePausedMessageTarget(sessionId);
  // A live session would take the message now, ahead of the resume it belongs to.
  if (!target) throw new Error('the session is not paused');

  const { path } = await deps.sendMessage({
    toSessionId: sessionId,
    toWorkerId: workerId,
    fromSessionId: SENDER,
    content,
    resolver: target.resolver,
  });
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
  if (!result.ok) throw new Error(result.error);

  return { discard: () => deps.discardDeferredNotifications(sessionId, path) };
}
