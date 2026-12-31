import { describe, it, expect } from 'bun:test';
import { toOnceDeliveryOutcome } from '../timer-delivery-outcome.js';

describe('toOnceDeliveryOutcome', () => {
  it('maps an accepted delivery to delivered', () => {
    expect(toOnceDeliveryOutcome({ ok: true })).toBe('delivered');
  });

  it('maps a deferred delivery (stored for the resume digest) to delivered', () => {
    expect(toOnceDeliveryOutcome({ ok: true, deferred: 'paused' })).toBe('delivered');
  });

  it('maps a queued delivery (kept by the outbox for retry) to delivered', () => {
    // Passes on main (boundary): `ok` alone decides. Worth having because the outbox reports a refused
    // live delivery as ok+queued, and the one-shot timer must be removed once its notice is recorded.
    expect(toOnceDeliveryOutcome({ ok: true, queued: true } as never)).toBe('delivered');
  });

  it('maps not-found to gone', () => {
    expect(toOnceDeliveryOutcome({ ok: false, error: 'x', reason: 'not-found' })).toBe('gone');
  });

  it('maps unsupported-worker (a worker that may not receive notifications) to unsupported', () => {
    expect(toOnceDeliveryOutcome({ ok: false, error: 'x', reason: 'unsupported-worker' })).toBe('unsupported');
  });

  it.each(['pty-inactive', 'pty-write-failed', 'embedded-delivery-failed', 'deferral-failed'] as const)(
    'maps %s to retry',
    (reason) => {
      expect(toOnceDeliveryOutcome({ ok: false, error: 'x', reason })).toBe('retry');
    },
  );
});
