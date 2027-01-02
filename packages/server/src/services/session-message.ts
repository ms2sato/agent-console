/**
 * A message from one session to another's worker: the message file, then the `[internal:message]`
 * notification that names it. Shared by the `send_session_message` MCP tool and the server's own
 * messages, so both carry the same fields and the same sender label.
 */
import type { Session } from '@agent-console/shared';
import { stripControlChars } from '../lib/pty-notification.js';
import type { SessionDataPathResolver } from '../lib/session-data-path-resolver.js';
import type { InterSessionMessageService, SendMessageResult } from './inter-session-message-service.js';
import type { SessionManager, WorkerNotificationResult } from './session-manager.js';

/**
 * Cap on a title's length, in characters, applied after stripping/collapsing
 * (never before -- truncating raw markup could sever a tag mid-span and leave
 * an unclosed `<`). 200 is a generous bound for display metadata
 * (sidebar/tab labels) while still bounding worst-case storage/render cost for
 * a caller-supplied title with no natural limit.
 */
export const MAX_TITLE_LENGTH = 200;

/** Truncate an already-stripped title to MAX_TITLE_LENGTH characters. */
export function truncateTitle(title: string): string {
  return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH) : title;
}

/**
 * Sanitize a notification-label candidate: strip control characters (via the
 * shared `stripControlChars` in lib/pty-notification.ts), then trim. Not
 * routed through `formatFieldValue` there directly because that function
 * also quotes/collapses whitespace for key=value PTY field encoding, which a
 * plain label embedded in prose does not want -- and because the
 * embedded-agent delivery surface never routes its `notification.summary`
 * through `formatFieldValue` at all (only the PTY branch's
 * `buildPtyNotificationText` does), so a label built from an unsanitized
 * title would reach one surface clean and the other raw.
 *
 * Each candidate in `describeSessionForNotification`'s fallback chain is run
 * through this BEFORE the emptiness test that decides whether to use it -- a
 * title or `worktreeId` made only of control characters (e.g. `'\x01'`)
 * survives a plain `.trim()` as non-empty, then strips down to `''` if the
 * order is reversed, producing a blank label instead of falling through to
 * the next candidate.
 */
function sanitizeLabelCandidate(value: string): string {
  return stripControlChars(value).trim();
}

/**
 * Build a human-readable label for a session to use in a notification
 * summary. This feeds the sole `summary` template below, shared by both
 * delivery surfaces (the PTY `[internal:message]` notification text and the
 * embedded-agent `notification.summary` -- the latter never passes through
 * the PTY-only control-char stripping in `pty-notification.ts`, so this
 * function's own sanitization is the only one either surface gets).
 *
 * Label precedence, each candidate sanitized (see `sanitizeLabelCandidate`)
 * and fallen through on emptiness: `title` -> else, for a `type: 'worktree'`
 * session, its `worktreeId` (the branch name) -> else the literal "quick
 * session" (also reached by a worktree session whose `worktreeId` is itself
 * empty after sanitizing). A short id prefix is always appended for
 * disambiguation, since two sessions can share a branch-derived label after
 * a re-dispatch.
 */
function describeSessionForNotification(session: Session): string {
  const idSuffix = ` (${session.id.slice(0, 8)})`;

  const sanitizedTitle = sanitizeLabelCandidate(session.title ?? '');
  if (sanitizedTitle) {
    return `${truncateTitle(sanitizedTitle)}${idSuffix}`;
  }

  if (session.type === 'worktree') {
    const sanitizedBranch = sanitizeLabelCandidate(session.worktreeId);
    if (sanitizedBranch) {
      return `${sanitizedBranch}${idSuffix}`;
    }
  }

  return `quick session${idSuffix}`;
}

export interface SessionMessageDeps {
  sessionManager: Pick<SessionManager, 'deliverWorkerNotification'>;
  interSessionMessageService: Pick<InterSessionMessageService, 'sendMessage'>;
}

export interface SessionMessageParams {
  from: Session;
  toSessionId: string;
  toWorkerId: string;
  content: string;
  /** The data path of the target session. */
  resolver: SessionDataPathResolver;
  /** No reply is asked for: no reply instructions are given. */
  noReply?: true;
}

/**
 * Write the message file and notify the target worker. The notification goes
 * through the single delivery seam (SessionManager.deliverWorkerNotification),
 * which branches on the target's worker kind internally (PTY write vs
 * EmbeddedAgentWorkerService.sendSystemNotification -- the latter also
 * activates a dormant worker on delivery, so no separate
 * activateEmbeddedAgentWorker call is needed here). The seam records the
 * notice, retries a refusal itself and writes the reply instructions from
 * `replyToSessionId`, which is omitted under `noReply`.
 */
export async function sendSessionMessage(
  deps: SessionMessageDeps,
  params: SessionMessageParams,
): Promise<SendMessageResult & { delivery: WorkerNotificationResult }> {
  const { from, toSessionId, toWorkerId, content, resolver } = params;
  const written = await deps.interSessionMessageService.sendMessage({
    toSessionId,
    toWorkerId,
    fromSessionId: from.id,
    content,
    resolver,
  });
  const delivery = await deps.sessionManager.deliverWorkerNotification(
    toSessionId,
    toWorkerId,
    {
      kind: 'internal-message',
      tag: 'internal:message',
      fields: {
        source: 'session',
        from: from.id,
        summary: `Message from session ${describeSessionForNotification(from)}`,
        path: written.path,
      },
      intent: 'triage',
    },
    { ...(params.noReply ? {} : { replyToSessionId: from.id }), sourceId: written.path },
  );
  return { ...written, delivery };
}
