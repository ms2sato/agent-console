/**
 * Sibling test for `queueConversionMessage`. The delivery of a stored entry on
 * resume is covered over a real `SessionManager` in
 * `packages/integration/src/session-convert-to-shared-boundary.test.ts`.
 */
import { describe, it, expect } from 'bun:test';
// Before any production module: the harness installs the fs mocks.
import { h, installConversionHoldHarness, createSession, workerOfType, ptyOf, ready, readLive, until, rowsOf } from './conversion-hold-harness.js';
import { CONVERSION_HOLD_REFUSAL } from '../conversion-trust-hold.js';
import type { Session } from '@agent-console/shared';
import {
  queueConversionMessage,
  sendConversionMessage,
  type ConversionMessageQueueDeps,
  type ConversionMessageSenderDeps,
} from '../conversion-message-queue.js';
import { InterSessionMessageService } from '../inter-session-message-service.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { buildWorktreeSession } from '../../__tests__/utils/build-test-data.js';

const PATH = '/messages/session-1/m1.md';

function makeDeps(overrides: Partial<ConversionMessageQueueDeps> = {}) {
  const sent: Array<Parameters<ConversionMessageQueueDeps['sendMessage']>[0]> = [];
  const notified: unknown[] = [];
  const discarded: string[][] = [];
  const removedFiles: string[] = [];
  const deps: ConversionMessageQueueDeps = {
    resolvePausedMessageTarget: async () => ({
      session: buildWorktreeSession({ id: 'session-1' }) as Session,
      resolver: new SessionDataPathResolver('/data', '/data'),
    }),
    sendMessage: async (params) => {
      sent.push(params);
      return { messageId: 'm1', path: PATH };
    },
    deliverWorkerNotification: async (...args) => {
      notified.push(args);
      return { ok: true, deferred: 'paused' };
    },
    discardDeferredNotifications: async (sessionId, sourceId) => {
      discarded.push([sessionId, sourceId]);
    },
    removeMessageFile: async (path) => {
      removedFiles.push(path);
    },
    ...overrides,
  };
  return { deps, sent, notified, discarded, removedFiles };
}

describe('queueConversionMessage', () => {
  it('writes the message file and stores a deferred internal message pointing at it', async () => {
    const { deps, sent, notified } = makeDeps();

    await queueConversionMessage(deps, 'session-1', 'w-1', 'the content').stored;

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

    const queued = queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    await queued.stored;
    expect(discarded).toEqual([]);
    await queued.discard();

    expect(discarded).toEqual([['session-1', PATH]]);
  });

  it('refuses a session that is not paused: a live worker would take the message ahead of the resume', async () => {
    const { deps, sent, notified } = makeDeps({ resolvePausedMessageTarget: async () => null });

    await expect(queueConversionMessage(deps, 'session-1', 'w-1', 'c').stored).rejects.toThrow('not paused');

    expect(sent).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('throws when the entry cannot be stored', async () => {
    const { deps } = makeDeps({
      deliverWorkerNotification: async () => ({ ok: false, error: 'disk full', reason: 'deferral-failed' }),
    });

    await expect(queueConversionMessage(deps, 'session-1', 'w-1', 'c').stored).rejects.toThrow('disk full');
  });

  it('publishes nothing when it is discarded while the message file is being written', async () => {
    const writing = Promise.withResolvers<void>();
    const written = Promise.withResolvers<{ messageId: string; path: string }>();
    const { deps, notified, discarded } = makeDeps({
      sendMessage: () => {
        writing.resolve();
        return written.promise;
      },
    });
    const queued = queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    await writing.promise;

    await queued.discard();
    written.resolve({ messageId: 'm-1', path: PATH });

    await expect(queued.stored).rejects.toThrow('discarded');
    expect(notified).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('removes an entry that is stored after it was discarded', async () => {
    const delivering = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<{ ok: true }>();
    const { deps, discarded } = makeDeps({
      deliverWorkerNotification: () => {
        delivering.resolve();
        return delivered.promise;
      },
    });
    const queued = queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    await delivering.promise;

    await queued.discard();
    expect(discarded).toEqual([['session-1', PATH]]);
    delivered.resolve({ ok: true });
    await queued.stored;

    expect(discarded).toEqual([['session-1', PATH], ['session-1', PATH]]);
  });

  it('keeps the file of a stored message, and removes it when the message is discarded', async () => {
    const { deps, removedFiles } = makeDeps();

    const queued = queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    await queued.stored;
    expect(removedFiles).toEqual([]);
    await queued.discard();

    expect(removedFiles).toEqual([PATH]);
  });

  it('removes a file that is written after the message was discarded', async () => {
    const writing = Promise.withResolvers<void>();
    const written = Promise.withResolvers<{ messageId: string; path: string }>();
    const { deps, removedFiles } = makeDeps({
      sendMessage: () => {
        writing.resolve();
        return written.promise;
      },
    });
    const queued = queueConversionMessage(deps, 'session-1', 'w-1', 'c');
    await writing.promise;

    await queued.discard();
    written.resolve({ messageId: 'm-1', path: PATH });

    await expect(queued.stored).rejects.toThrow('discarded');
    expect(removedFiles).toEqual([PATH]);
  });

  it('removes the file of a message whose entry cannot be stored', async () => {
    const { deps, removedFiles } = makeDeps({
      deliverWorkerNotification: async () => ({ ok: false, error: 'disk full', reason: 'deferral-failed' }),
    });

    await expect(queueConversionMessage(deps, 'session-1', 'w-1', 'c').stored).rejects.toThrow('disk full');

    expect(removedFiles).toEqual([PATH]);
  });
});

describe('sendConversionMessage', () => {
  const LIVE = new SessionDataPathResolver('/live', '/live');

  function senderDeps(overrides: Partial<ConversionMessageSenderDeps> = {}) {
    const base = makeDeps({ deliverWorkerNotification: async () => ({ ok: true }) });
    const deps: ConversionMessageSenderDeps = { ...base.deps, getLiveResolver: () => LIVE, ...overrides };
    return { ...base, deps };
  }

  it('delivers to a running session, calling onHandOff right before the delivery', async () => {
    const order: string[] = [];
    const { deps, sent } = senderDeps({
      deliverWorkerNotification: async () => {
        order.push('deliver');
        return { ok: true };
      },
    });

    await sendConversionMessage(deps, 'session-1', 'w-1', 'c', {
      requireRunning: true,
      onHandOff: () => order.push('hand-off'),
    }).stored;

    expect(order).toEqual(['hand-off', 'deliver']);
    expect(sent[0]!.resolver).toBe(LIVE);
  });

  it('asks the seam for an immediate-only delivery: the conversion keeps its own hold and must not be recorded by the outbox', async () => {
    const seen: unknown[] = [];
    const { deps } = senderDeps({
      deliverWorkerNotification: async (_sessionId, _workerId, _params, opts) => {
        seen.push(opts);
        return { ok: true };
      },
    });

    await sendConversionMessage(deps, 'session-1', 'w-1', 'c', { requireRunning: true }).stored;

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ immediateOnly: true });
  });

  it('hands onSubmitted to the delivery, which alone knows when the Enter is written', async () => {
    let submitted = 0;
    const { deps } = senderDeps({
      deliverWorkerNotification: async (_sessionId, _workerId, _params, opts) => {
        opts?.onSubmitted?.();
        return { ok: true };
      },
    });

    await sendConversionMessage(deps, 'session-1', 'w-1', 'c', {
      requireRunning: true,
      onSubmitted: () => (submitted += 1),
    }).stored;

    expect(submitted).toBe(1);
  });

  it.each(['paused', 'held'] as const)('with requireRunning, a message deferred as %s is withdrawn and rejected', async (deferred) => {
    const { deps, discarded, removedFiles } = senderDeps({
      deliverWorkerNotification: async () => ({ ok: true, deferred }),
    });

    await expect(
      sendConversionMessage(deps, 'session-1', 'w-1', 'c', { requireRunning: true }).stored,
    ).rejects.toThrow('not running');
    expect(discarded).toEqual([['session-1', PATH]]);
    expect(removedFiles).toContain(PATH);
  });

  it('without requireRunning, a paused session keeps the message', async () => {
    const { deps, discarded } = senderDeps({
      getLiveResolver: () => null,
      deliverWorkerNotification: async () => ({ ok: true, deferred: 'paused' }),
    });

    await sendConversionMessage(deps, 'session-1', 'w-1', 'c', { requireRunning: false }).stored;

    expect(discarded).toEqual([]);
  });

  it('rejects when the session can take no message, and removes the file of a failed delivery', async () => {
    const gone = senderDeps({ getLiveResolver: () => null, resolvePausedMessageTarget: async () => null });
    await expect(
      sendConversionMessage(gone.deps, 'session-1', 'w-1', 'c', { requireRunning: false }).stored,
    ).rejects.toThrow('cannot receive');
    expect(gone.sent).toEqual([]);

    const failing = senderDeps({
      deliverWorkerNotification: async () => ({ ok: false, error: 'PTY is not active', reason: 'pty-inactive' }),
    });
    await expect(
      sendConversionMessage(failing.deps, 'session-1', 'w-1', 'c', { requireRunning: true }).stored,
    ).rejects.toThrow('PTY is not active');
    expect(failing.removedFiles).toEqual([PATH]);
  });
});

describe('queueConversionMessage and the hold of the completion message', () => {
  installConversionHoldHarness();

  it('stores a row that the resume recognises as the conversion message and holds', async () => {
    const session = await createSession();
    const workerId = workerOfType(session, 'agent').id;
    await h.manager.pauseSession(session.id, 'user');
    const messages = new InterSessionMessageService();

    await queueConversionMessage(
      {
        resolvePausedMessageTarget: (id) => h.manager.resolvePausedMessageTarget(id),
        sendMessage: (params) => messages.sendMessage(params),
        deliverWorkerNotification: (s, w, params, options) => h.manager.deliverWorkerNotification(s, w, params, options),
        discardDeferredNotifications: (id, sourceId) => h.manager.discardDeferredNotifications(id, sourceId),
        removeMessageFile: async () => {},
      },
      session.id,
      workerId,
      'the content',
    ).stored;
    await h.manager.resumeSession(session.id);
    ready(ptyOf(session.id, workerId));

    await until(() => readLive.mock.calls.length > 0);
    await expect(h.manager.sendMessage(session.id, null, workerId, 'echo')).rejects.toThrow(CONVERSION_HOLD_REFUSAL);
    expect(await rowsOf(session.id)).toHaveLength(1);
  });
});
