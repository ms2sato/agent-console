import type { WorkerNotificationResult } from '../services/session-manager.js';
import type { OnceDeliveryOutcome } from '../services/timer-manager.js';

/**
 * What a one-shot timer does with a delivery result: an accepted, queued (recorded by the notification
 * outbox, which retries it) or deferred-to-digest notification is delivered; a worker that no longer
 * exists will never take it (gone); the remaining refusals (the notice could not be recorded, or a caller
 * that does not record) may clear later (retry).
 */
export function toOnceDeliveryOutcome(result: WorkerNotificationResult): OnceDeliveryOutcome {
  if (result.ok) return 'delivered';
  return result.reason === 'not-found' ? 'gone' : 'retry';
}
