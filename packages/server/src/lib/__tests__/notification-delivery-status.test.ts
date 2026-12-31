import { describe, it, expect } from 'bun:test';
import { toDeliveryStatus } from '../notification-delivery-status.js';
import type { WorkerNotificationFailureReason } from '../../services/session-manager.js';

const QUEUED = {
  delivery: 'queued',
  note: 'Stored. AgentConsole delivers it when the worker can take it; do not send it again.',
} as const;
const PAUSED = {
  delivery: 'paused',
  note: 'Stored. The session is paused; it is delivered after someone resumes the session. Do not send it again.',
} as const;

// A Record, so that a new failure reason does not compile until it is listed here.
const FAILURE_REASONS: Record<WorkerNotificationFailureReason, true> = {
  'not-found': true,
  'pty-inactive': true,
  'pty-write-failed': true,
  'embedded-delivery-failed': true,
  'unsupported-worker': true,
  'deferral-failed': true,
};

describe('toDeliveryStatus', () => {
  it('reports a plain success as delivered, with no note', () => {
    expect(toDeliveryStatus({ ok: true })).toEqual({ ok: true, answer: { delivery: 'delivered' } });
  });

  it('reports a queued notice as queued', () => {
    expect(toDeliveryStatus({ ok: true, queued: true })).toEqual({ ok: true, answer: QUEUED });
  });

  it('reports a notice stored for a held worker as queued', () => {
    expect(toDeliveryStatus({ ok: true, deferred: 'held' })).toEqual({ ok: true, answer: QUEUED });
  });

  it('reports a notice stored for a paused session as paused', () => {
    expect(toDeliveryStatus({ ok: true, deferred: 'paused' })).toEqual({ ok: true, answer: PAUSED });
  });

  it.each(Object.keys(FAILURE_REASONS) as WorkerNotificationFailureReason[])(
    'reports the failure %s as an error naming the reason and nothing from the underlying message',
    (reason) => {
      const status = toDeliveryStatus({ ok: false, reason, error: '/data/secret-session/owner-name failed' });

      expect(status).toEqual({
        ok: false,
        error:
          `The message was not delivered and is not stored for later (${reason}). ` +
          'The target was not told about it; sending it again is safe.',
      });
    },
  );
});
