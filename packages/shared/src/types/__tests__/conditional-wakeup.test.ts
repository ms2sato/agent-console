import { describe, it, expect } from 'bun:test';
import type { ConditionalWakeupInfo } from '../conditional-wakeup.js';

describe('ConditionalWakeupInfo', () => {
  it('should allow constructing a running wakeup', () => {
    const info: ConditionalWakeupInfo = {
      id: 'wakeup-1',
      sessionId: 'session-1',
      workerId: 'worker-1',
      intervalSeconds: 30,
      conditionScript: 'exit 0',
      onTrueMessage: 'Done',
      createdAt: '2026-01-01T00:00:00Z',
      checkCount: 0,
      status: 'running',
    };

    expect(info.status).toBe('running');
  });

  it('should allow every documented status value, including completed_blocked (Issue #2376)', () => {
    const statuses: ConditionalWakeupInfo['status'][] = [
      'running',
      'suspended',
      'completed_true',
      'completed_timeout',
      'completed_blocked',
      'cancelled',
    ];

    for (const status of statuses) {
      const info: ConditionalWakeupInfo = {
        id: 'wakeup-1',
        sessionId: 'session-1',
        workerId: 'worker-1',
        intervalSeconds: 30,
        conditionScript: 'exit 0',
        onTrueMessage: 'Done',
        createdAt: '2026-01-01T00:00:00Z',
        checkCount: 0,
        status,
      };
      expect(info.status).toBe(status);
    }
  });
});
