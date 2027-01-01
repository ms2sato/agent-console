/**
 * Point one child session at its parent session after the parent was created again, and tell it.
 * Spec: docs/design/bootstrap-config.md, "A child's parent link".
 *
 * It depends on no state of the bootstrap pass, so it can be called while the server runs, for a child
 * or a parent that is running or paused. It does not log: the caller reports the outcome.
 */
import { canReceiveNotifications, type Session } from '@agent-console/shared';
import { toDeliveryStatus } from '../../lib/notification-delivery-status.js';
import type { WorkerNotificationResult } from '../session-manager.js';

/** The fixed text of the message to a re-linked child. */
export const PARENT_RECREATED_MESSAGE =
  'Sent by the server: your parent session was created again. Report to the session named in the reply instructions of this message from now on.';

export interface RelinkChildDeps {
  /** Asks the session store: a paused session that is not in memory exists. Throws when it cannot be read. */
  sessionExists(sessionId: string): Promise<boolean>;
  setParentLink(sessionId: string, link: { parentSessionId: string; parentWorkerId: string }): Promise<boolean>;
  sendSessionMessage(params: {
    from: Session;
    toSessionId: string;
    toWorkerId: string;
    content: string;
  }): Promise<WorkerNotificationResult>;
}

/**
 * The rule that says a child's link is to be written: it names a session that is not the parent's
 * current one and no longer exists. A child with no parent, or with a link to another session that is
 * still there, is left alone. Returns that dead id, else null. Throws when the store cannot be read:
 * unknown is never taken for gone.
 *
 * `parentSessionId` is undefined when the parent's session is not made yet (a dry run).
 */
export async function findDeadParentLink(
  child: Pick<Session, 'parentSessionId'>,
  parentSessionId: string | undefined,
  sessionExists: RelinkChildDeps['sessionExists'],
): Promise<string | null> {
  const linked = child.parentSessionId;
  if (!linked || linked === parentSessionId) return null;
  return (await sessionExists(linked)) ? null : linked;
}

/** The fixed reason of a parent that cannot take a child's reports. */
export const PARENT_WITHOUT_WORKER_REASON = 'parent session has no agent worker';

type Why = { reason: string } | { errorName: string };

export type RelinkOutcome =
  | { kind: 'unchanged' }
  /** Nothing was written and nothing was sent. */
  | { kind: 'failed'; why: Why }
  /** The link was written; `messageFailure` is set when the child could not be told. */
  | { kind: 'relinked'; previousParentSessionId: string; messageFailure?: Why };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

async function tellChild(child: Session, parent: Session, deps: RelinkChildDeps): Promise<Why | undefined> {
  const worker = child.workers.find(canReceiveNotifications);
  if (worker === undefined) return { reason: 'session has no agent worker' };
  try {
    const delivery = await deps.sendSessionMessage({
      from: parent,
      toSessionId: child.id,
      toWorkerId: worker.id,
      content: PARENT_RECREATED_MESSAGE,
    });
    return toDeliveryStatus(delivery).ok ? undefined : { reason: 'the message was refused' };
  } catch (error) {
    return { errorName: errorName(error) };
  }
}

/** Write the child's link when {@link findDeadParentLink} says so, then send it the message. Never throws. */
export async function relinkChild(child: Session, parent: Session, deps: RelinkChildDeps): Promise<RelinkOutcome> {
  let previousParentSessionId: string;
  try {
    const dead = await findDeadParentLink(child, parent.id, deps.sessionExists);
    if (dead === null) return { kind: 'unchanged' };
    previousParentSessionId = dead;
    const parentWorker = parent.workers.find(canReceiveNotifications);
    if (parentWorker === undefined) return { kind: 'failed', why: { reason: PARENT_WITHOUT_WORKER_REASON } };
    // The stored link is written before anything is sent to the child.
    const written = await deps.setParentLink(child.id, { parentSessionId: parent.id, parentWorkerId: parentWorker.id });
    if (!written) return { kind: 'failed', why: { reason: 'the link could not be written' } };
  } catch (error) {
    return { kind: 'failed', why: { errorName: errorName(error) } };
  }
  const messageFailure = await tellChild(child, parent, deps);
  return {
    kind: 'relinked',
    previousParentSessionId,
    ...(messageFailure !== undefined ? { messageFailure } : {}),
  };
}
