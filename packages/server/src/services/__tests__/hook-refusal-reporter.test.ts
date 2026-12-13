import { describe, expect, it, mock } from 'bun:test';
import { sandboxSettingsFinding } from '@agent-console/shared';
import { hookRefusalReporter } from '../hook-refusal-reporter.js';
import type { SandboxSettingsCheck } from '../sandbox-settings-check.js';

describe('hookRefusalReporter', () => {
  const findings = [sandboxSettingsFinding('blocks', { file: '/f', layer: 'user', problem: 'p', fix: 'x' })];

  it.each([
    ['a known account', { id: 'user-1' }, 'user-1'],
    ['an account with no user', null, null],
  ])('reports %s as a background-operation refusal, with the origin session', async (_name, user, userId) => {
    const reportRefusal = mock<SandboxSettingsCheck['reportRefusal']>(() => {});
    const report = hookRefusalReporter({ reportRefusal }, { findByUsername: async () => user as never });

    report(findings, { originSessionId: 'session-1', username: 'alice' });

    const [trigger, subject, reported] = reportRefusal.mock.calls[0]!;
    expect(trigger).toBe('other');
    expect(reported).toBe(findings);
    expect(await (subject as () => Promise<unknown>)()).toEqual({
      username: 'alice',
      sessionId: 'session-1',
      sessionOwnerUserId: userId,
      actingUserId: userId,
    });
  });
});
