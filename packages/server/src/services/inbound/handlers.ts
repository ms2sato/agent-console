import type {
  InboundEventType,
  InboundEventSummary,
  InboundSystemEvent,
  PtyNotificationIntent,
  Session,
} from '@agent-console/shared';
import type { InboundEventPtyNotification } from '../../lib/pty-notification.js';
import { canReceiveNotifications } from '@agent-console/shared';
import type { SessionManager } from '../session-manager.js';
import { triggerRefresh } from '../git-diff-service.js';
import { createLogger } from '../../lib/logger.js';
import type { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { EXTERNAL_MESSAGE_NEXT_STEP, GITHUB_NOTICE_NEXT_STEP, toInstructionExcerpt } from '../../lib/inbound-instruction-excerpt.js';

/** Event types that AgentWorkerHandler actually handles */
type AgentWorkerEventType = 'ci:completed' | 'ci:failed' | 'issue:labeled' | 'pr:merged' | 'pr:review_comment' | 'pr:changes_requested' | 'pr:comment' | 'external:message';

/** Longest branch name shown in a notice's `branch` field. */
const MAX_NOTICE_BRANCH_LENGTH = 200;

/** Set of valid AgentWorkerEventType values for runtime validation */
const AGENT_WORKER_EVENT_TYPES: ReadonlySet<string> = new Set<AgentWorkerEventType>([
  'ci:completed', 'ci:failed', 'issue:labeled', 'pr:merged', 'pr:review_comment', 'pr:changes_requested', 'pr:comment', 'external:message',
]);

function isAgentWorkerEventType(type: string): type is AgentWorkerEventType {
  return AGENT_WORKER_EVENT_TYPES.has(type);
}

export interface EventTarget {
  sessionId: string;
  workerId?: string;
  /**
   * How this target was resolved:
   * - `'match'`: a direct branch/worktree match -- the event's tree IS
   *   this session's tree.
   * - `'parent'`: the live parent of a matching session. The parent's own
   *   working tree has nothing to do with the originating event's tree
   *   (a delegate's child branch, typically), even though the parent is
   *   still a valid delivery target for a notification.
   * - `'fallback'`: the repository's designated Orchestrator-session
   *   fallback, used when nothing else matched. Same as `'parent'`, its
   *   own working tree has nothing to do with the originating event's
   *   tree.
   * `DiffWorkerHandler` must act ONLY on `'match'` -- refreshing a
   * `'parent'` or `'fallback'` target's git-diff worker would refresh the
   * wrong tree.
   */
  provenance: 'match' | 'parent' | 'fallback';
}

/**
 * Whether AgentWorkerHandler.handle() can deliver a notification to this
 * session -- i.e. whether it has an agent-shaped worker at all (a PTY
 * `agent` worker, or an `embedded-agent` worker). Delivery itself routes
 * through SessionManager.deliverWorkerNotification, which branches by the
 * resolved worker's kind (PTY write vs the embedded-agent loop) -- this
 * predicate only decides eligibility, not the delivery mechanism.
 *
 * This is deliberately NOT gated on PTY liveness: for a PTY `agent` worker,
 * writeWorkerInput silently no-ops (returns false, logs a warn) rather than
 * throwing when the pty is null, so a worker existing (even with a
 * currently-null pty) already IS today's actual delivery-success condition.
 * For an `embedded-agent` worker, the delivery seam's embedded branch
 * activates a dormant worker (one with `activated: false`) before delivery
 * via `ensureDeliverable`, so liveness is likewise not a precondition here.
 * Single writer: any code that needs to know "can this session receive an
 * issue:labeled-style notification" calls this, rather than re-deriving the
 * check.
 */
export function canDeliverToAgentWorker(session: Session): boolean {
  return session.workers.some(canReceiveNotifications);
}

/**
 * The worker an inbound notification is delivered to when the target names
 * none: the first agent-shaped worker in `session.workers` order. Single
 * writer: the handler and anything that must name the same worker beforehand
 * (the per-target delivery files) both call this.
 */
export function findDeliverableWorkerId(session: Session): string | undefined {
  return session.workers.find(canReceiveNotifications)?.id;
}

/**
 * The result of a handler's attempt to act on an inbound event for one
 * target, distinguishing "nothing to do here" from "should have delivered
 * and could not" -- job-handler.ts maps these to the notification
 * ledger's terminal status: `'handled'` / `'not-applicable'` both mean
 * the processing attempt completed without a delivery failure (->
 * `delivered`), while `'delivery-failed'` means the handler determined it
 * SHOULD deliver but the delivery itself failed (-> `failed`). This is a
 * fact about THIS handler's own attempt, not about whether some other
 * handler for the same target succeeded.
 */
export type HandlerOutcome = 'handled' | 'not-applicable' | 'delivery-failed';

export interface InboundHandleOptions {
  jobId: string;
}

export interface InboundEventHandler {
  /** Handler identifier */
  readonly handlerId: string;
  /** Event types this handler supports (inbound events only) */
  readonly supportedEvents: InboundEventType[];
  /**
   * Handle the event for a specific target.
   * @param event - The inbound event (already validated by job-handler)
   * @param target - The target session/worker to notify
   * @param opts - `jobId` is the inbound job that produced this event; the
   * agent-worker handler records it as the deferred notification's `source_id`.
   * @returns `'handled'` if the handler performed an action, `'not-applicable'`
   * if it had nothing to do (e.g. no deliverable worker), `'delivery-failed'`
   * if it determined delivery should happen but the delivery itself failed.
   */
  handle(event: InboundSystemEvent, target: EventTarget, opts: InboundHandleOptions): Promise<HandlerOutcome>;
}

/**
 * Minimal SessionManager interface required by inbound handlers.
 * Narrowed to only the methods actually used, reducing coupling.
 */
type InboundSessionManager = Pick<SessionManager, 'getSession' | 'resolvePausedMessageTarget' | 'deliverWorkerNotification'> &
  // Only `external:message` needs a live session's data path resolver (to name its delivery files);
  // a paused session's resolver comes from `resolvePausedMessageTarget`.
  Partial<Pick<SessionManager, 'getPathResolverForSessionId'>>;

export interface InboundHandlerDependencies {
  sessionManager: InboundSessionManager;
  broadcastToApp: (message: { type: 'inbound-event'; sessionId: string; event: InboundEventSummary }) => void;
}

export function createInboundHandlers(deps: InboundHandlerDependencies): InboundEventHandler[] {
  return [
    new AgentWorkerHandler(deps.sessionManager),
    new DiffWorkerHandler(deps.sessionManager),
    new UINotificationHandler(deps.broadcastToApp),
  ];
}

const handlerLogger = createLogger('inbound-handlers');

class AgentWorkerHandler implements InboundEventHandler {
  readonly handlerId = 'agent-worker';
  readonly supportedEvents: InboundEventType[] = [
    'ci:completed', 'ci:failed', 'issue:labeled', 'pr:merged',
    'pr:review_comment', 'pr:changes_requested', 'pr:comment', 'external:message',
  ];

  constructor(private sessionManager: InboundSessionManager) {}

  async handle(event: InboundSystemEvent, target: EventTarget, opts: InboundHandleOptions): Promise<HandlerOutcome> {
    // A paused session is not in memory; resolve it from persistence so the
    // delivery seam can defer to it (the resolver returns null for a live,
    // deleted or orphaned session).
    // The resolver reads persistence and can reject; this handler's contract
    // is "an outcome, never a rejection", so a failed lookup is a failed
    // delivery attempt.
    let session: Session | undefined;
    let pausedResolver: SessionDataPathResolver | undefined;
    try {
      session = this.sessionManager.getSession(target.sessionId);
      if (!session) {
        const paused = await this.sessionManager.resolvePausedMessageTarget(target.sessionId);
        session = paused?.session;
        pausedResolver = paused?.resolver;
      }
    } catch (err) {
      handlerLogger.error(
        { err, sessionId: target.sessionId, eventType: event.type },
        'Could not resolve the target session from persistence for inbound event',
      );
      return 'delivery-failed';
    }
    if (!session) return 'not-applicable';

    if (!target.workerId && !canDeliverToAgentWorker(session)) return 'not-applicable';

    // First match in `session.workers` order, deterministic, same as
    // today's `find`.
    const workerId = target.workerId ?? findDeliverableWorkerId(session);
    if (!workerId) return 'not-applicable';

    const sessionId = target.sessionId;
    // Validate event type at runtime before using it in the exhaustive switch
    if (!isAgentWorkerEventType(event.type)) {
      handlerLogger.warn(
        { eventType: event.type, sessionId, workerId },
        'Unexpected event type received by AgentWorkerHandler',
      );
      return 'not-applicable';
    }

    let fields: InboundEventPtyNotification['fields'];
    if (event.type === 'external:message') {
      const built = this.buildExternalMessageFields(event, sessionId, workerId, pausedResolver);
      if (!built) return 'delivery-failed';
      fields = built;
    } else {
      const branch = event.metadata.branch ?? 'unknown';
      fields = {
        type: event.type,
        source: event.source,
        repo: event.metadata.repositoryName ?? 'unknown',
        // Only the shown value is bounded; routing reads metadata.branch.
        branch: branch.length <= MAX_NOTICE_BRANCH_LENGTH ? branch : 'N/A',
        url: event.metadata.url ?? 'N/A',
        summary: event.summary,
        ...(event.source === 'github' ? { next_step: GITHUB_NOTICE_NEXT_STEP } : {}),
      };
    }

    // The seam's PTY branch never throws (writePtyNotification's own
    // failures are caught inside SessionManager.deliverWorkerNotification
    // and reported via `{ ok: false }`), but the embedded-agent branch can
    // reject (e.g. an activation failure surfacing through
    // ensureDeliverable, or an onData callback throwing). This handler's
    // contract to job-handler.ts is "false, never a rejection" -- catch
    // here so both failure shapes end up in the same place.
    let result: Awaited<ReturnType<InboundSessionManager['deliverWorkerNotification']>>;
    try {
      result = await this.sessionManager.deliverWorkerNotification(sessionId, workerId, {
        kind: 'inbound-event',
        tag: `inbound:${event.type}`,
        fields,
        intent: this.resolveIntent(event.type),
      }, { sourceId: opts.jobId });
    } catch (err) {
      handlerLogger.warn(
        { err, sessionId, workerId, eventType: event.type },
        'notification delivery failed for inbound event',
      );
      return 'delivery-failed';
    }
    if (!result.ok) {
      handlerLogger.warn(
        { error: result.error, sessionId, workerId, eventType: event.type },
        'notification delivery failed for inbound event',
      );
      return 'delivery-failed';
    }

    // `deferred: true` means the session is paused and the notification is
    // stored for its resume digest -- the delivery obligation is met, so the
    // ledger row becomes `delivered` exactly as for a live delivery.
    return 'handled';
  }

  /**
   * Fields-only notification for `external:message`: neither the sender's text
   * nor the multi-line operator instruction is ever a field value. The agent
   * reads them from the two per-target files named by `body_path` (untrusted,
   * sender) and `instruction_path` (operator-trusted); only a one-line excerpt
   * of the instruction rides in a field. Returns null (logged) when the
   * per-target paths cannot be derived, which is a failed delivery.
   */
  private buildExternalMessageFields(
    event: InboundSystemEvent,
    sessionId: string,
    workerId: string,
    pausedResolver: SessionDataPathResolver | undefined,
  ): InboundEventPtyNotification['fields'] | null {
    const deliveryId = event.metadata.deliveryId;
    const resolver = pausedResolver ?? this.sessionManager.getPathResolverForSessionId?.(sessionId);
    if (!deliveryId || !resolver) {
      handlerLogger.warn(
        { sessionId, workerId, eventType: event.type, hasDeliveryId: Boolean(deliveryId), hasResolver: Boolean(resolver) },
        'Cannot derive the delivery file paths for an external:message event',
      );
      return null;
    }
    let paths: ReturnType<SessionDataPathResolver['getInboundWebhookDeliveryPaths']>;
    try {
      paths = resolver.getInboundWebhookDeliveryPaths(sessionId, workerId, deliveryId);
    } catch (err) {
      handlerLogger.warn(
        { err, sessionId, workerId, eventType: event.type },
        'Invalid delivery file path segment for an external:message event',
      );
      return null;
    }
    const { attachmentsFetched, attachmentsSkipped } = event.metadata;
    return {
      type: event.type,
      source: event.source,
      repo: event.metadata.repositoryName ?? 'unknown',
      branch: 'N/A',
      url: event.metadata.url ?? 'N/A',
      summary: event.summary,
      next_step: EXTERNAL_MESSAGE_NEXT_STEP,
      instruction_excerpt: toInstructionExcerpt(event.metadata.instructionExcerpt ?? ''),
      instruction_path: paths.instructionPath,
      body_path: paths.bodyPath,
      delivery_id: deliveryId,
      // Only when the sender listed files: a message without any keeps the earlier text exactly.
      ...(attachmentsFetched !== undefined && attachmentsSkipped !== undefined
        ? { attachments_fetched: String(attachmentsFetched), attachments_skipped: String(attachmentsSkipped) }
        : {}),
    };
  }

  private resolveIntent(type: AgentWorkerEventType): PtyNotificationIntent {
    switch (type) {
      case 'ci:completed':
      case 'pr:merged':
        return 'inform';
      case 'ci:failed':
      case 'issue:labeled':
      case 'pr:review_comment':
      case 'pr:changes_requested':
      case 'pr:comment':
      case 'external:message':
        return 'triage';
      default: {
        const _exhaustive: never = type;
        throw new Error(`Unhandled event type: ${_exhaustive}`);
      }
    }
  }
}

class DiffWorkerHandler implements InboundEventHandler {
  readonly handlerId = 'diff-worker';
  readonly supportedEvents: InboundEventType[] = ['ci:completed', 'pr:merged'];

  constructor(private sessionManager: InboundSessionManager) {}

  async handle(_event: InboundSystemEvent, target: EventTarget, _opts: InboundHandleOptions): Promise<HandlerOutcome> {
    if (target.provenance !== 'match') return 'not-applicable';

    const session = this.sessionManager.getSession(target.sessionId);
    if (!session) return 'not-applicable';

    const hasDiffWorker = session.workers.some((worker) => worker.type === 'git-diff');
    if (!hasDiffWorker) return 'not-applicable';

    triggerRefresh(session.locationPath);
    return 'handled';
  }
}

class UINotificationHandler implements InboundEventHandler {
  readonly handlerId = 'ui-notification';
  readonly supportedEvents: InboundEventType[] = [
    'ci:failed', 'issue:closed', 'issue:labeled', 'pr:merged',
    'pr:review_comment', 'pr:changes_requested', 'pr:comment',
  ];

  constructor(private broadcastToApp: InboundHandlerDependencies['broadcastToApp']) {}

  async handle(event: InboundSystemEvent, target: EventTarget, _opts: InboundHandleOptions): Promise<HandlerOutcome> {
    this.broadcastToApp({
      type: 'inbound-event',
      sessionId: target.sessionId,
      event: {
        type: event.type,
        source: event.source,
        summary: event.summary,
        metadata: event.metadata,
      },
    });
    return 'handled';
  }
}
