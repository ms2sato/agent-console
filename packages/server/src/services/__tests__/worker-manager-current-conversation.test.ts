/**
 * What a worker keeps for the question lasts one activation.
 */
import {
  installCurrentConversationHarness,
  setup,
  settled,
  agentWorker,
} from './current-conversation-harness.js';
import { describe, it, expect } from 'bun:test';
import { MockPty } from '../../__tests__/utils/mock-pty.js';

describe('WorkerManager: the configuration directory kept on a worker', () => {
  installCurrentConversationHarness();

  it('drops the kept configuration directory when the worker is activated again', async () => {
    const { manager, sessionId, workerId, worker } = await setup();
    worker.claudeConfigDir = '/home/testuser/.claude';
    await (worker.pty as MockPty).simulateExit(0);
    await settled(manager, sessionId);

    expect(await manager.restoreWorker(sessionId, workerId)).toMatchObject({ success: true });
    await settled(manager, sessionId);

    expect(agentWorker(manager, sessionId, workerId)).toBe(worker);
    expect(worker.claudeConfigDir).toBeUndefined();
  });
});
