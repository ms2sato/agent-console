import { describe, expect, it } from 'bun:test';
import type { SessionManager } from '../../session-manager.js';
import { createRestartNotices } from '../session-ports.js';

type Delivery = Parameters<SessionManager['deliverWorkerNotification']>;

describe('createRestartNotices', () => {
  function recording() {
    const calls: Delivery[] = [];
    const notices = createRestartNotices({
      deliverWorkerNotification: async (...args: Delivery) => {
        calls.push(args);
        return { ok: true };
      },
    });
    return { calls, notices };
  }

  it.each([
    ['server-restart', 'sent because the server restarted.'],
    ['agent-relaunch', 'sent because the agent ended unexpectedly and was started again.'],
    ['agent-recreate', "sent because the session's agent worker was deleted and created again."],
  ] as const)('says in the summary why the prompt is sent (%s)', async (cause, why) => {
    const { calls, notices } = recording();
    const onSubmitted = () => {};

    await notices.deliverRestartNotice('s1', 'w1', 'watch', 'go on', cause, onSubmitted);

    const [sessionId, workerId, params, options] = calls[0]!;
    expect([sessionId, workerId, params.kind]).toEqual(['s1', 'w1', 'internal-restart-prompt']);
    expect(params.fields).toEqual({
      source: 'bootstrap',
      summary: `Operator instruction from the bootstrap config (prompts.onRestart), ${why} Carry out the instruction in prompt.`,
      prompt: 'go on',
    });
    expect(options).toEqual({ sourceId: 'bootstrap:onRestart:watch', replaceSourceId: true, onSubmitted });
  });
});
