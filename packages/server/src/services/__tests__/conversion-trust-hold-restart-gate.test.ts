/**
 * Topic-split test for `ConversionTrustHolds`: which restarted workers that no
 * flush ever held are gated. Over the real SessionManager.
 */
import { describe, it, expect } from 'bun:test';
import {
  h,
  installConversionHoldHarness,
  conversionParams,
  timerParams,
  settle,
  until,
  rowsOf,
  ptyOf,
  ready,
  createSession,
  workerOfType,
  held,
} from './conversion-hold-harness.js';
import { getDatabase } from '../../database/connection.js';
import { SqliteDeferredWorkerNotificationRepository } from '../../repositories/sqlite-deferred-worker-notification-repository.js';
import type { MockPty } from '../../__tests__/utils/mock-pty.js';
import { CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';

interface HoldState {
  isHeld(sessionId: string, workerId: string): boolean;
  mustGateAgain(sessionId: string, workerId: string): boolean;
}
const holdState = () => (h.manager as unknown as { conversionHolds: HoldState }).conversionHolds;

/** What the server typed as a notification or digest. */
const notices = (pty: MockPty) => pty.writtenData.filter((data) => data.includes('[internal:'));

describe('SessionManager: the restart gate of a worker that was never held', () => {
  installConversionHoldHarness();

  it("gates it while a sibling's conversion message is stored in a shared session", async () => {
    const { session, workerId: siblingId } = await held();
    const added = (await h.manager.createWorker(session.id, {
      type: 'agent',
      agentId: CLAUDE_CODE_AGENT_ID,
      name: 'Claude 2',
    }))!;
    expect(holdState().mustGateAgain(session.id, added.id)).toBe(false);
    expect((await rowsOf(session.id)).map((row) => row.workerId)).toEqual([siblingId]);

    await h.manager.restartAgentWorker(session.id, added.id, 'fresh');
    const pty = ptyOf(session.id, added.id);
    ready(pty);
    await until(() => holdState().isHeld(session.id, added.id));
    await settle();

    expect(await h.manager.deliverWorkerNotification(session.id, added.id, timerParams('AFTER'))).toEqual({
      ok: true,
      deferred: 'held',
    });
    expect(notices(pty)).toEqual([]);
  });

  it('does not gate it in a personal session for a message stored for another worker', async () => {
    const session = await createSession({ createdBy: h.ownerId });
    const workerId = workerOfType(session, 'agent').id;
    const another = (await h.manager.createWorker(session.id, {
      type: 'agent',
      agentId: CLAUDE_CODE_AGENT_ID,
      name: 'Claude 2',
    }))!;
    await new SqliteDeferredWorkerNotificationRepository(getDatabase()).insert(
      {
        id: crypto.randomUUID(),
        sessionId: session.id,
        workerId: another.id,
        kind: 'internal-message',
        sourceId: '/messages/conversion.md',
        paramsJson: JSON.stringify(conversionParams()),
        replyToSessionId: null,
        createdAt: new Date().toISOString(),
      },
      100,
    );

    await h.manager.restartAgentWorker(session.id, workerId, 'fresh');
    const pty = ptyOf(session.id, workerId);
    ready(pty);
    await settle();

    expect(holdState().isHeld(session.id, workerId)).toBe(false);
    expect(await h.manager.deliverWorkerNotification(session.id, workerId, timerParams('AFTER'))).toEqual({ ok: true });
    expect(notices(pty)).toHaveLength(1);
  });
});
