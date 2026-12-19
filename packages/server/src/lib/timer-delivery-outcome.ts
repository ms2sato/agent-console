import type { WorkerNotificationResult } from '../services/session-manager.js';
import type { OnceDeliveryOutcome } from '../services/timer-manager.js';

/**
 * What a one-shot timer does with a delivery result: an accepted (or deferred-to-digest) notification is
 * delivered; a worker that no longer exists will never take it (gone); every other refusal, such as a
 * terminal worker with no active PTY after a restart, may clear later (retry).
 */
export function toOnceDeliveryOutcome(result: WorkerNotificationResult): OnceDeliveryOutcome {
  if (result.ok) return 'delivered';
  return result.reason === 'not-found' ? 'gone' : 'retry';
}
