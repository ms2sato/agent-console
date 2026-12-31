import type { WorkerNotificationResult } from '../services/session-manager.js';

const QUEUED_NOTE = 'Stored. AgentConsole delivers it when the worker can take it; do not send it again.';
const PAUSED_NOTE =
  'Stored. The session is paused; it is delivered after someone resumes the session. Do not send it again.';

/** What a sender is told about a notice that was taken or stored. */
export type DeliveryAnswer =
  | { delivery: 'delivered' }
  | { delivery: 'queued' | 'paused'; note: string };

/** `ok: false`: the notice was neither taken nor stored. `error` names the failure reason only. */
export type DeliveryStatus = { ok: true; answer: DeliveryAnswer } | { ok: false; error: string };

export function toDeliveryStatus(result: WorkerNotificationResult): DeliveryStatus {
  if (!result.ok) {
    return {
      ok: false,
      error:
        `The message was not delivered and is not stored for later (${result.reason}). ` +
        'The target was not told about it; sending it again is safe.',
    };
  }
  const { deferred } = result;
  switch (deferred) {
    case 'paused':
      return { ok: true, answer: { delivery: 'paused', note: PAUSED_NOTE } };
    case 'held':
      return { ok: true, answer: { delivery: 'queued', note: QUEUED_NOTE } };
    case undefined:
      return {
        ok: true,
        answer: result.queued ? { delivery: 'queued', note: QUEUED_NOTE } : { delivery: 'delivered' },
      };
    default: {
      const _exhaustive: never = deferred;
      return _exhaustive;
    }
  }
}
