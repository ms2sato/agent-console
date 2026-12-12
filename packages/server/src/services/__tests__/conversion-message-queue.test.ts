/**
 * Sibling test for `queueConversionMessage`. The delivery of a stored entry on
 * resume is covered over a real `SessionManager` in
 * `packages/integration/src/session-convert-to-shared-boundary.test.ts`.
 */
import { describe, it, expect } from 'bun:test';
import { queueConversionMessage, type ConversionMessageQueueDeps } from '../conversion-message-queue.js';

const PATH = '/messages/session-1/m1.md';

function makeDeps(overrides: Partial<ConversionMessageQueueDeps> = {}) {
  const sent: Array<Parameters<ConversionMessageQueueDeps['sendMessage']>[0]> = [];
  const notified: unknown[] = [];
  const discarded: string[][] = [];
  const deps: ConversionMessageQueueDeps = {
    resolvePausedMessageTarget: async () =>
      ({ resolver: {} }) as unknown as Awaited<ReturnType<ConversionMessageQueueDeps['resolvePausedMessageTarget']>>,
    sendMessage: async (params) => {
      sent.push(params);
      return { messageId: 'm1', path: PATH };
    },
    deliverWorkerNotification: async (...args) => {
      notified.push(args);
      return { ok: true, deferred: true };
    },
    discardDeferredNotifications: async (sessionId, sourceId) => {
      discarded.push([sessionId, sourceId]);
    },
    ...overrides,
  };
  return { deps, sent, notified, discarded };
}

describe('queueConversionMessage', () => {
  it('writes the message file and stores a deferred internal message pointing at it', async () => {
    const { deps, sent, notified } = makeDeps();

    await queueConversionMessage(deps, 'session-1', 'w-1', 'the content');

    expect(sent).toMatchObject([
      { toSessionId: 'session-1', toWorkerId: 'w-1', fromSessionId: 'session-conversion', content: 'the content' },
    ]);
    expect(notified).toEqual([
      [
        'session-1',
        'w-1',
        {
          kind: 'internal-message',
          tag: 'internal:message',
          fields: {
            source: 'system',
            from: 'session-conversion',
            summary: 'About the conversion of this session to a shared session. Read the file at path.',
            path: PATH,
          },
          intent: 'triage',
        },
        { sourceId: PATH },
      ],
    ]);
  });

  it('discard removes the stored entry, identified by its file', async () => {
    const { deps, discarded } = makeDeps();

    const queued = await queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    expect(discarded).toEqual([]);
    await queued.discard();

    expect(discarded).toEqual([['session-1', PATH]]);
  });

  it('refuses a session that is not paused: a live worker would take the message ahead of the resume', async () => {
    const { deps, sent, notified } = makeDeps({ resolvePausedMessageTarget: async () => null });

    await expect(queueConversionMessage(deps, 'session-1', 'w-1', 'c')).rejects.toThrow('not paused');

    expect(sent).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('throws when the entry cannot be stored', async () => {
    const { deps } = makeDeps({
      deliverWorkerNotification: async () => ({ ok: false, error: 'disk full', reason: 'deferral-failed' }),
    });

    await expect(queueConversionMessage(deps, 'session-1', 'w-1', 'c')).rejects.toThrow('disk full');
  });
});
