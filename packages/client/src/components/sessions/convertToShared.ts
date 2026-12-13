import type { Session } from '@agent-console/shared';

/**
 * Whether the "Convert to shared session..." action is offered. The server stays
 * the authority; this only decides whether the action is worth showing:
 * the session is personal, it is a worktree session, the viewer is its owner,
 * and its repository has a bound shared account.
 */
export function canConvertToShared(args: {
  session: Session | undefined;
  currentUserId: string | null | undefined;
  repositorySharedAccountUsername: string | null | undefined;
}): boolean {
  const { session, currentUserId, repositorySharedAccountUsername } = args;
  if (!session || session.type !== 'worktree') return false;
  if (session.isShared) return false;
  if (!currentUserId || session.createdBy !== currentUserId) return false;
  return Boolean(repositorySharedAccountUsername);
}

/**
 * True when `next` shows a session that the client previously held as personal
 * now owned by a shared account. A session the client did not know yet is not a
 * conversion.
 */
export function becameShared(previous: Session | undefined, next: Session): boolean {
  return previous !== undefined && !previous.isShared && next.isShared;
}

/** Whether the session has a worker that is asked to prepare before a conversion. */
export function hasAgentWorker(session: Session): boolean {
  return session.workers.some((w) => w.type === 'agent' || w.type === 'embedded-agent');
}

/** What the dialog needs to be shown; captured when the menu item is chosen. */
export interface ConvertToSharedRequest {
  sharedAccountUsername: string | null;
  sessionTitle?: string;
  hasAgentWorker: boolean;
}
