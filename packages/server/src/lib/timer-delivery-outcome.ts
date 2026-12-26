import type { WorkerNotificationResult } from '../services/session-manager.js';
import type { OnceDeliveryOutcome } from '../services/timer-manager.js';

/**
 * What a timer does with a delivery result: an accepted, queued (recorded by the notification outbox,
 * which retries it) or deferred-to-digest notification is delivered; a worker that no longer exists is
 * gone; a worker that may not receive notifications is unsupported; every other failure (the notice could
 * not be recorded, or it was refused while nothing is recorded, such as a session being deleted) may
 * clear later (retry).
 */
export function toOnceDeliveryOutcome(result: WorkerNotificationResult): OnceDeliveryOutcome {
  if (result.ok) return 'delivered';
  if (result.reason === 'not-found') return 'gone';
  return result.reason === 'unsupported-worker' ? 'unsupported' : 'retry';
}
