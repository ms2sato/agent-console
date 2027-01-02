import { describe, expect, it } from 'bun:test';
import type { Session } from '@agent-console/shared';
import type { SessionDataPathResolver } from '../../../lib/session-data-path-resolver.js';
import type { SessionManager } from '../../session-manager.js';
import { createRestartNotices, createSessionMessagePort } from '../session-ports.js';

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

describe('createSessionMessagePort', () => {
  const from: Session = {
    id: 'from-session',
    type: 'quick',
    locationPath: '/work',
    status: 'active',
    activationState: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    workers: [],
    recoveryState: 'healthy',
    isShared: false,
    prepareForConversion: null,
  };

  async function deliveryOptions(noReply?: true) {
    const calls: Delivery[] = [];
    const port = createSessionMessagePort(
      {
        deliverWorkerNotification: async (...args: Delivery) => {
          calls.push(args);
          return { ok: true };
        },
        getPathResolverForSessionId: () => ({}) as SessionDataPathResolver,
        resolvePausedMessageTarget: async () => null,
      },
      { sendMessage: async () => ({ messageId: 'm1', path: '/messages/m1.md' }) },
    );
    await port({ from, toSessionId: 's1', toWorkerId: 'w1', content: 'hello', ...(noReply ? { noReply } : {}) });
    expect(calls).toHaveLength(1);
    return calls[0]![3];
  }

  it('passes noReply on, so the delivery has no session to reply to', async () => {
    expect(await deliveryOptions(true)).toEqual({ sourceId: '/messages/m1.md' });
  });

  it('gives the delivery the sender to reply to without noReply', async () => {
    expect(await deliveryOptions()).toEqual({ replyToSessionId: 'from-session', sourceId: '/messages/m1.md' });
  });
});
