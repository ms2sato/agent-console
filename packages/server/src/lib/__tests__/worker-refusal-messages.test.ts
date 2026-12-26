import { describe, it, expect } from 'bun:test';
import { notificationTargetRefusal } from '../worker-refusal-messages.js';

describe('notificationTargetRefusal', () => {
  it('names the worker, the session and the kinds that may be a target', () => {
    expect(notificationTargetRefusal('w-1', 's-1')).toBe(
      'Worker w-1 in session s-1 cannot receive notifications: requires an agent or embedded-agent worker',
    );
  });
});
