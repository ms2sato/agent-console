/**
 * What happens to a notification of each kind when its target worker belongs
 * to a paused (or pausing) session. The single place that lists kinds for this
 * decision: the delivery seam (`SessionManager.deliverWorkerNotification`)
 * branches on {@link PAUSE_DISPOSITION}, nothing else enumerates kinds.
 *
 * - `defer`: stored in `deferred_worker_notifications` and delivered inside the
 *   one digest the worker receives on resume.
 * - `suspended-at-source`: the producer itself does not run while paused (timers
 *   and conditional wakeups are suspended by the pause participants), so a
 *   notification of this kind arriving at the seam is a bug to log, not to store.
 * - `live-only`: written directly to an already-live worker by a caller that
 *   never goes through the seam; meaningless once the session is paused.
 *
 * See docs/design/session-pause-resume.md.
 */
import type { PtyNotificationKind } from '@agent-console/shared';

export type PauseDisposition = 'defer' | 'suspended-at-source' | 'live-only';

export const PAUSE_DISPOSITION = {
  'inbound-event': 'defer',
  'internal-message': 'defer',
  'internal-process': 'defer',
  'internal-todo-resolved': 'defer',
  'internal-todo-comment': 'defer',
  'internal-worker-interrupted': 'defer',
  'internal-paused-digest': 'defer',
  'internal-restart-prompt': 'defer',
  'internal-timer': 'suspended-at-source',
  'internal-conditional-wakeup': 'suspended-at-source',
  'internal-review-comment': 'live-only',
  'internal-reviewed': 'live-only',
  'internal-agent-spawn-failed': 'live-only',
} as const satisfies Record<PtyNotificationKind, PauseDisposition>;

/**
 * What the delivery seam does when a LIVE worker refuses a notification of each kind (its PTY is not
 * active, an embedded worker fails to start).
 *
 * - `queue`: the notification is recorded before delivery and retried until the worker takes it.
 * - `fail`: nothing is recorded; the refusal is the caller's result, as before the outbox. These are
 *   about an already-live worker and meaningless later (review nudges, a failed agent spawn).
 *
 * See docs/design/session-pause-resume.md, "Notification outbox".
 */
export type RefusalDisposition = 'queue' | 'fail';

export const REFUSAL_DISPOSITION = {
  'inbound-event': 'queue',
  'internal-message': 'queue',
  'internal-process': 'queue',
  'internal-todo-resolved': 'queue',
  'internal-todo-comment': 'queue',
  'internal-worker-interrupted': 'queue',
  'internal-paused-digest': 'queue',
  'internal-restart-prompt': 'queue',
  'internal-timer': 'queue',
  'internal-conditional-wakeup': 'queue',
  'internal-review-comment': 'fail',
  'internal-reviewed': 'fail',
  'internal-agent-spawn-failed': 'fail',
} as const satisfies Record<PtyNotificationKind, RefusalDisposition>;

/**
 * When the notification outbox retries a refused delivery. A PTY worker is checked every `ptyMs` (the
 * check costs nothing while its terminal is absent). An embedded worker is attempted at each offset
 * after its FIRST refusal, then no more until something kicks it (the worker came up, or a new
 * notification arrived), because each attempt can start a model turn.
 */
export const NOTIFICATION_RETRY_DEFAULTS = {
  ptyMs: 60_000,
  embeddedOffsetsMs: [60_000, 5 * 60_000, 30 * 60_000],
} as const;

/**
 * The idle gate for notices typed into an agent terminal. The terminal is quiet, and takes a notice, once
 * it has printed nothing, and no person has written to it, for `quietMs`. A notice held because the agent is busy or a human is typing is
 * typed anyway once it has waited `maxWaitMs` since it was recorded, or since the agent last stopped asking
 * if that is later; one held because the agent is asking has no bound. After a person writes to a terminal
 * that is asking, it takes no notice until `answerQuietMs` have passed since their last key (within the same bound).
 * See docs/design/session-pause-resume.md, "Idle gate for agent terminals".
 */
export const NOTIFICATION_IDLE_GATE_DEFAULTS = {
  maxWaitMs: 120_000,
  quietMs: 2_000,
  answerQuietMs: 30_000,
} as const;

/**
 * When the Enter of a notice typed into an agent terminal is written: once visible output followed the
 * text and nothing was printed for `quietMs`, never before `minMs`; after `noEchoMs` with no visible
 * output, or `echoCapMs` after the first one, it is written anyway. Measured with Claude Code only.
 * See docs/design/session-pause-resume.md, "Enter after the text has settled".
 */
export const NOTIFICATION_ENTER_DEFAULTS = {
  minMs: 150,
  quietMs: 300,
  noEchoMs: 15_000,
  echoCapMs: 10_000,
} as const;

/** The kinds stored while a session is paused, derived from {@link PAUSE_DISPOSITION}. */
export const DEFERRABLE_NOTIFICATION_KINDS = (
  Object.keys(PAUSE_DISPOSITION) as PtyNotificationKind[]
).filter((kind) => PAUSE_DISPOSITION[kind] === 'defer');

/** Rows kept per session; beyond this the oldest is dropped (FIFO). No time-based retention. */
export const MAX_DEFERRED_NOTIFICATIONS_PER_SESSION = 100;
