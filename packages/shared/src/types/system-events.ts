import type { OutboundTriggerEventType } from './notification.js';

/** Event types received from external sources */
export type InboundEventType =
  | 'ci:completed'          // CI/CD pipeline succeeded
  | 'ci:failed'             // CI/CD pipeline failed
  | 'issue:closed'          // Issue was closed
  | 'issue:labeled'         // Issue opened or an existing Issue got a configured trigger label added
  | 'pr:merged'             // Pull request was merged
  | 'pr:review_comment'     // PR review comment was posted
  | 'pr:changes_requested'  // PR changes requested
  | 'pr:comment'            // PR general comment posted
  | 'external:message';     // Message delivered by a signed generic webhook endpoint

/** All system event types (inbound + outbound triggers) */
export type SystemEventType = InboundEventType | OutboundTriggerEventType;

/** Event sources */
export type EventSource =
  | 'github'    // GitHub webhooks
  | 'gitlab'    // GitLab webhooks
  | 'webhook'   // Generic signed inbound webhook endpoints
  | 'internal'; // Agent Console internal events

export interface SystemEventMetadata {
  /** Repository identifier (e.g., 'owner/repo') */
  repositoryName?: string;
  /** Branch name */
  branch?: string;
  /** URL to event details (for display) */
  url?: string;
  /** Commit SHA (used for CI completion aggregation) */
  commitSha?: string;
  /** Label names relevant to the event. For `issue:labeled`: the single ADDED label (labeled action) or the full initial label set (opened action). */
  labels?: string[];
  /**
   * Scoped to `external:message`. Id of the repository whose designated Orchestrator sessions
   * receive the event. Used for routing only; never rendered.
   */
  targetRepositoryId?: string;
  /**
   * Scoped to `external:message`. Name of the per-target file directory for the delivery
   * (`inbound-webhook:<endpointId>:<webhookId>`); the handler derives the body and instruction
   * file paths from it. Never routed on.
   */
  deliveryId?: string;
  /**
   * Scoped to `external:message`. First non-empty line of the endpoint's instruction text, at most
   * 120 characters. Used for rendering only; the full text travels as a file.
   */
  instructionExcerpt?: string;
  /**
   * Scoped to `external:message`, present only when the message listed attachments. How many of
   * them were fetched; rendered as `attachments_fetched`. The sender's file URLs never travel.
   */
  attachmentsFetched?: number;
  /**
   * Scoped to `external:message`, present only when the message listed attachments. How many of
   * them were not fetched for any reason; rendered as `attachments_skipped`.
   */
  attachmentsSkipped?: number;
}

/**
 * System-wide event representing a meaningful occurrence.
 * Used for both inbound (external → internal) and outbound (internal → external) flows.
 */
export interface SystemEvent {
  /** Event type in format `entity:action`. */
  type: SystemEventType;
  /** Event source - WHERE the event originated. */
  source: EventSource;
  /** Event timestamp (ISO 8601) */
  timestamp: string;
  /** Target session (if applicable) */
  sessionId?: string;
  /** Target worker (if applicable) */
  workerId?: string;
  /** Structured metadata for event routing and matching */
  metadata: SystemEventMetadata;
  /** Full event-specific payload (raw data from source) */
  payload: unknown;
  /** Human-readable summary */
  summary: string;
}

/** Inbound system event */
export type InboundSystemEvent = SystemEvent & { type: InboundEventType };

/** Intent classification for PTY notifications */
export type PtyNotificationIntent = 'triage' | 'inform';

/**
 * Notification kinds deliverable via buildPtyNotificationText
 * (packages/server/src/lib/pty-notification.ts). Duplicated here (not
 * imported) because that module is server-internal and the wire-protocol
 * EmbeddedAgentServerEvent.notification field (shared) must not depend on
 * it -- see EmbeddedAgentRestoredToolCall in types/embedded-agent.ts for
 * the same layering rationale. Keep in sync when a new PTY notification
 * kind is added to pty-notification.ts's WritePtyNotificationParams union.
 */
export const PTY_NOTIFICATION_KINDS = [
  'inbound-event',
  'internal-message',
  'internal-timer',
  'internal-review-comment',
  'internal-reviewed',
  'internal-process',
  'internal-conditional-wakeup',
  'internal-agent-spawn-failed',
  'internal-worker-interrupted',
  'internal-todo-resolved',
  'internal-todo-comment',
  'internal-paused-digest',
  'internal-restart-prompt',
] as const;
export type PtyNotificationKind = (typeof PTY_NOTIFICATION_KINDS)[number];

/** Summary payload for WebSocket notifications */
export interface InboundEventSummary {
  type: InboundEventType;
  source: EventSource;
  summary: string;
  metadata: SystemEventMetadata;
}
