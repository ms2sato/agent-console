/** `relinkChild` on its own, as a caller outside the bootstrap pass uses it. */
import { describe, it, expect } from 'bun:test';
import type { Session } from '@agent-console/shared';
import { buildQuickSession } from '../../../__tests__/utils/build-test-data.js';
import { PARENT_RECREATED_MESSAGE, findDeadParentLink, relinkChild, type RelinkChildDeps } from '../relink-child.js';

const session = (id: string, parentSessionId?: string): Session =>
  buildQuickSession({
    id,
    parentSessionId,
    workers: [
      {
        id: `${id}-w0`,
        type: 'agent',
        name: 'Agent',
        agentId: 'claude-code-builtin',
        createdAt: '2026-01-01T00:00:00.000Z',
        activated: true,
      },
    ],
  });

function deps(existing: string[] = []) {
  const events: unknown[] = [];
  const value: RelinkChildDeps = {
    sessionExists: async (id) => existing.includes(id),
    setParentLink: async (id, link) => (events.push(['link', id, link]), true),
    sendSessionMessage: async ({ from, toSessionId, toWorkerId, content }) => (
      events.push(['message', from.id, toSessionId, toWorkerId, content]), { ok: true }
    ),
  };
  return { events, value };
}

describe('relinkChild', () => {
  it('writes the link, then sends the fixed message as the parent', async () => {
    const { events, value } = deps();

    const outcome = await relinkChild(session('child', 'gone'), session('parent'), value);

    expect(outcome).toEqual({ kind: 'relinked', previousParentSessionId: 'gone' });
    expect(events).toEqual([
      ['link', 'child', { parentSessionId: 'parent', parentWorkerId: 'parent-w0' }],
      ['message', 'parent', 'child', 'child-w0', PARENT_RECREATED_MESSAGE],
    ]);
  });

  it.each([
    ['no parent', undefined],
    ['the parent itself', 'parent'],
    ['another session that exists', 'other'],
  ])('leaves a child linked to %s alone', async (_name, linked) => {
    const { events, value } = deps(['parent', 'other']);

    expect(await relinkChild(session('child', linked), session('parent'), value)).toEqual({ kind: 'unchanged' });
    expect(events).toEqual([]);
  });

  it('findDeadParentLink does not take a failed read for a session that is gone', async () => {
    const failing = async (): Promise<boolean> => {
      throw new TypeError('store unavailable');
    };

    await expect(findDeadParentLink({ parentSessionId: 'x' }, 'parent', failing)).rejects.toThrow('store unavailable');
  });
});
