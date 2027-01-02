/**
 * Topic-split test for `SessionMetadataService.setParentLink`: the order of its writes. Its effect on a
 * real row is pinned in `session-manager-inactive-metadata.test.ts`.
 */
import { describe, it, expect } from 'bun:test';
import { SessionMetadataService, type SessionMetadataDeps } from '../session-metadata-service.js';
import { JsonSessionRepository } from '../../repositories/json-session-repository.js';
import { buildInternalQuickSession, buildQuickSession } from '../../__tests__/utils/build-test-data.js';

describe('SessionMetadataService.setParentLink', () => {
  it('resolves only after the save of a running session has finished, and broadcasts after it', async () => {
    const events: string[] = [];
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => (finishSave = resolve));
    const session = buildInternalQuickSession([], { id: 's', parentSessionId: 'old', parentWorkerId: 'old-w' });
    const service = new SessionMetadataService({
      getSession: () => session,
      isResumeInProgress: () => false,
      // Never read or written for a running session.
      sessionRepository: new JsonSessionRepository('/unused/sessions.json'),
      persistSession: async () => {
        await saved;
        events.push('saved');
      },
      toPublicSession: () => buildQuickSession({ id: 's' }),
      getSessionLifecycleCallbacks: () => ({ onSessionUpdated: () => void events.push('broadcast') }),
      updateGitDiffWorkersAfterBranchRename: async () => {},
    } satisfies SessionMetadataDeps);

    const writing = service.setParentLink('s', { parentSessionId: 'new', parentWorkerId: 'new-w' })
      .then(() => events.push('resolved'));
    expect(events).toEqual([]);
    finishSave();
    await writing;

    expect(events).toEqual(['saved', 'broadcast', 'resolved']);
    expect(session).toMatchObject({ parentSessionId: 'new', parentWorkerId: 'new-w' });
  });
});
