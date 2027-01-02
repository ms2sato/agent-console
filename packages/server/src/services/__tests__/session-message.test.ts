import { describe, it, expect } from 'bun:test';
import { buildQuickSession } from '../../__tests__/utils/build-test-data.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { MAX_TITLE_LENGTH, sendSessionMessage, truncateTitle } from '../session-message.js';

describe('sendSessionMessage', () => {
  it('writes the file first, then notifies the worker with its path, the sender label and a reply target', async () => {
    const events: unknown[] = [];
    const resolver = new SessionDataPathResolver('/data/base', '/data');

    const sent = await sendSessionMessage(
      {
        interSessionMessageService: {
          sendMessage: async (params) => (events.push(['file', params]), { messageId: 'm1', path: '/data/m1.md' }),
        },
        sessionManager: {
          deliverWorkerNotification: async (...args) => (events.push(['notify', ...args]), { ok: true }),
        },
      },
      {
        from: buildQuickSession({ id: '12345678-abcd', title: '\x01 Watch ' }),
        toSessionId: 'target',
        toWorkerId: 'worker',
        content: 'body',
        resolver,
      },
    );

    expect(sent).toEqual({ messageId: 'm1', path: '/data/m1.md', delivery: { ok: true } });
    expect(events).toEqual([
      ['file', { toSessionId: 'target', toWorkerId: 'worker', fromSessionId: '12345678-abcd', content: 'body', resolver }],
      [
        'notify',
        'target',
        'worker',
        {
          kind: 'internal-message',
          tag: 'internal:message',
          fields: {
            source: 'session',
            from: '12345678-abcd',
            summary: 'Message from session Watch (12345678)',
            path: '/data/m1.md',
          },
          intent: 'triage',
        },
        { replyToSessionId: '12345678-abcd', sourceId: '/data/m1.md' },
      ],
    ]);
  });

  it('truncateTitle cuts at the maximum length', () => {
    expect(truncateTitle('a'.repeat(MAX_TITLE_LENGTH + 1))).toHaveLength(MAX_TITLE_LENGTH);
    expect(truncateTitle('short')).toBe('short');
  });
});

describe('sendSessionMessage with noReply', () => {
  it('gives the delivery no session to reply to', async () => {
    const opts: unknown[] = [];
    await sendSessionMessage(
      {
        interSessionMessageService: { sendMessage: async () => ({ messageId: 'm1', path: '/data/m1.md' }) },
        sessionManager: { deliverWorkerNotification: async (...args) => (opts.push(args[3]), { ok: true }) },
      },
      {
        from: buildQuickSession({ id: '12345678-abcd' }),
        toSessionId: 'target',
        toWorkerId: 'worker',
        content: 'body',
        resolver: new SessionDataPathResolver('/data/base', '/data'),
        noReply: true,
      },
    );

    expect(opts).toEqual([{ sourceId: '/data/m1.md' }]);
  });
});
