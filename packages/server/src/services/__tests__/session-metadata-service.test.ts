import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import {
  buildInternalWorktreeSession,
  buildInternalQuickSession,
  buildPersistedWorktreeSession,
  buildPersistedGitDiffWorker,
} from '../../__tests__/utils/build-test-data.js';
import { SessionMetadataService, type SessionMetadataDeps } from '../session-metadata-service.js';
import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import type { InternalSession } from '../internal-types.js';
import type { Session } from '@agent-console/shared';
import type { SessionRepository } from '../../repositories/session-repository.js';

function createMockSessionRepository(overrides?: Partial<SessionRepository>): SessionRepository {
  return {
    findAll: mock(() => Promise.resolve([])),
    findById: mock(() => Promise.resolve(null)),
    findByServerPid: mock(() => Promise.resolve([])),
    save: mock(() => Promise.resolve()),
    saveAll: mock(() => Promise.resolve()),
    delete: mock(() => Promise.resolve()),
    update: mock(() => Promise.resolve(true)),
    findPaused: mock(() => Promise.resolve([])),
    findAllSessionRefs: mock(() => Promise.resolve([])),
    restorePause: mock(() => Promise.resolve(true)),
    setPauseOrigin: mock(() => Promise.resolve(true)),
    findSessionRefsByRepositoryId: mock(() => Promise.resolve([])),
    ...overrides,
  };
}

function createMockDeps(overrides?: Partial<SessionMetadataDeps>): SessionMetadataDeps {
  return {
    getSession: mock(() => undefined),
    isResumeInProgress: mock(() => false),
    sessionRepository: createMockSessionRepository(),
    persistSession: mock(() => Promise.resolve()),
    toPublicSession: mock((session: InternalSession) => ({ id: session.id }) as Session),
    getSessionLifecycleCallbacks: mock(() => undefined),
    updateGitDiffWorkersAfterBranchRename: mock(() => Promise.resolve()),
    ...overrides,
  };
}

describe('SessionMetadataService', () => {
  let deps: SessionMetadataDeps;
  let service: SessionMetadataService;

  beforeEach(() => {
    resetGitMocks();

    deps = createMockDeps();
    service = new SessionMetadataService(deps);
  });

  describe('updateSessionMetadata - active session', () => {
    it('should update title for active session', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'old-branch', locationPath: '/test/path' });
      const onSessionUpdated = mock(() => {});
      deps = createMockDeps({
        getSession: mock(() => session),
        getSessionLifecycleCallbacks: () => ({ onSessionUpdated }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.updateSessionMetadata('session-1', { title: 'New Title' });

      expect(result.success).toBe(true);
      expect(result.title).toBe('New Title');
      expect(session.title).toBe('New Title');
      expect(deps.persistSession).toHaveBeenCalledWith(session);
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateSessionMetadata - inactive session', () => {
    it('should return error when session not found anywhere', async () => {
      const result = await service.updateSessionMetadata('nonexistent', { title: 'Test' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('session_not_found');
    });

    it('should update title for inactive session', async () => {
      const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch', locationPath: '/test/path' });
      deps = createMockDeps({
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(persisted)),
        }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.updateSessionMetadata('session-3', { title: 'Updated Title' });

      expect(result).toEqual({ success: true, title: 'Updated Title' });
      expect(deps.sessionRepository.update).toHaveBeenCalledWith('session-3', { title: 'Updated Title' });
      expect(deps.sessionRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('while a resume of an inactive session is in progress', () => {
    function depsOfPersistedSession(overrides?: Partial<SessionMetadataDeps>) {
      const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch' });
      return createMockDeps({
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(persisted)),
        }),
        ...overrides,
      });
    }

    it('refuses a title edit without writing', async () => {
      deps = depsOfPersistedSession({ isResumeInProgress: mock(() => true) });
      service = new SessionMetadataService(deps);

      await expect(service.updateSessionMetadata('session-3', { title: 'New Title' })).rejects.toThrow(
        'Session session-3 is busy with another request: a resume is in progress. Try again once it finishes.',
      );
      expect(deps.sessionRepository.update).not.toHaveBeenCalled();
    });

    it('fails a branch sync without writing', async () => {
      deps = depsOfPersistedSession({ isResumeInProgress: mock(() => true) });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-3', 'new-branch');

      expect(result).toEqual({ success: false, error: 'session_lifecycle_busy' });
      expect(deps.sessionRepository.update).not.toHaveBeenCalled();
    });

    it('refuses a title edit when the resume starts during the row read', async () => {
      let resuming = false;
      const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch' });
      deps = createMockDeps({
        isResumeInProgress: mock(() => resuming),
        sessionRepository: createMockSessionRepository({
          findById: mock(async () => {
            resuming = true;
            return persisted;
          }),
        }),
      });
      service = new SessionMetadataService(deps);

      await expect(service.updateSessionMetadata('session-3', { title: 'New Title' })).rejects.toThrow(
        'a resume is in progress',
      );
      expect(deps.sessionRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('a session that enters memory during the write', () => {
    const paths = [
      {
        name: 'title edit',
        write: (target: SessionMetadataService) => target.updateSessionMetadata('session-3', { title: 'New Title' }),
      },
      {
        name: 'branch sync',
        write: (target: SessionMetadataService) => target.syncBranchFromGit('session-3', 'new-branch'),
      },
    ];

    function depsWithResumeDuringWrite(persistSession: SessionMetadataDeps['persistSession']) {
      const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch' });
      const live = buildInternalWorktreeSession([], { id: 'session-3', worktreeId: 'old-branch' });
      let resumed = false;
      return createMockDeps({
        getSession: mock(() => (resumed ? live : undefined)),
        persistSession,
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(persisted)),
          update: mock(() => {
            resumed = true;
            return Promise.resolve(true);
          }),
        }),
      });
    }

    for (const path of paths) {
      it(`answers session_not_found when the row is gone at the write of a ${path.name}`, async () => {
        const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch' });
        deps = createMockDeps({
          sessionRepository: createMockSessionRepository({
            findById: mock(() => Promise.resolve(persisted)),
            update: mock(() => Promise.resolve(false)),
          }),
        });

        const result = await path.write(new SessionMetadataService(deps));

        expect(result).toEqual({ success: false, error: 'session_not_found' });
        // One lookup only: nothing is looked up in memory for a row that is gone.
        expect(deps.getSession).toHaveBeenCalledTimes(1);
      });

      it(`answers success when the live save of a ${path.name} is refused by a pause`, async () => {
        const persistSession = mock(() => Promise.reject(new SessionPausingError('session-3')));
        deps = depsWithResumeDuringWrite(persistSession);

        const result = await path.write(new SessionMetadataService(deps));

        expect(persistSession).toHaveBeenCalledTimes(1);
        expect(result.success).toBe(true);
      });

      // Fails on f53ece98: the refusal was rethrown.
      it(`answers success when the live save of a ${path.name} is refused by a deletion`, async () => {
        const persistSession = mock(() => Promise.reject(new SessionDeletingError('session-3')));
        deps = depsWithResumeDuringWrite(persistSession);

        const result = await path.write(new SessionMetadataService(deps));

        expect(persistSession).toHaveBeenCalledTimes(1);
        expect(result.success).toBe(true);
      });

      it(`rejects when the live save of a ${path.name} fails otherwise`, async () => {
        deps = depsWithResumeDuringWrite(mock(() => Promise.reject(new Error('disk full'))));

        await expect(path.write(new SessionMetadataService(deps))).rejects.toThrow('disk full');
      });
    }
  });

  describe('callback broadcasting', () => {
    it('should not broadcast for inactive session updates', async () => {
      const onSessionUpdated = mock(() => {});
      const persisted = buildPersistedWorktreeSession({ id: 'session-3', worktreeId: 'old-branch', locationPath: '/test/path' });
      deps = createMockDeps({
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(persisted)),
        }),
        getSessionLifecycleCallbacks: () => ({ onSessionUpdated }),
      });
      service = new SessionMetadataService(deps);

      await service.updateSessionMetadata('session-3', { title: 'New Title' });

      expect(onSessionUpdated).not.toHaveBeenCalled();
    });

    it('should broadcast for active session updates', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'old-branch', locationPath: '/test/path' });
      const onSessionUpdated = mock(() => {});
      deps = createMockDeps({
        getSession: mock(() => session),
        getSessionLifecycleCallbacks: () => ({ onSessionUpdated }),
      });
      service = new SessionMetadataService(deps);

      await service.updateSessionMetadata('session-1', { title: 'New Title' });

      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    });

    it('should handle missing lifecycle callbacks gracefully', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'old-branch', locationPath: '/test/path' });
      deps = createMockDeps({
        getSession: mock(() => session),
        getSessionLifecycleCallbacks: () => undefined,
      });
      service = new SessionMetadataService(deps);

      const result = await service.updateSessionMetadata('session-1', { title: 'New Title' });

      expect(result.success).toBe(true);
    });
  });

  describe('syncBranchFromGit', () => {
    it('should update worktreeId without calling gitRenameBranch for active session', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'old-branch', locationPath: '/test/path' });
      const onSessionUpdated = mock(() => {});
      deps = createMockDeps({
        getSession: mock(() => session),
        getSessionLifecycleCallbacks: () => ({ onSessionUpdated }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-1', 'new-branch');

      expect(result.success).toBe(true);
      expect(result.branch).toBe('new-branch');
      expect(session.worktreeId).toBe('new-branch');
      expect(deps.persistSession).toHaveBeenCalledWith(session);
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      // gitRenameBranch should NOT have been called (it's in the git mock)
      expect(mockGit.renameBranch).not.toHaveBeenCalled();
    });

    it('should skip update when branch has not changed', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'same-branch' });
      deps = createMockDeps({
        getSession: mock(() => session),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-1', 'same-branch');

      expect(result.success).toBe(true);
      expect(result.branch).toBe('same-branch');
      expect(deps.persistSession).not.toHaveBeenCalled();
    });

    it('should return error for non-worktree session', async () => {
      const session = buildInternalQuickSession();
      deps = createMockDeps({
        getSession: mock(() => session),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-1', 'new-branch');

      expect(result.success).toBe(false);
      expect(result.error).toContain('worktree');
    });

    it('should update inactive session in persistence without git rename', async () => {
      const persisted = buildPersistedWorktreeSession({
        id: 'session-3',
        worktreeId: 'old-branch',
        locationPath: '/test/path',
        workers: [
          buildPersistedGitDiffWorker({ id: 'w1', name: 'Diff', baseCommit: 'old-commit' }),
        ],
      });
      deps = createMockDeps({
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(persisted)),
        }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-3', 'new-branch');

      expect(result.success).toBe(true);
      expect(result.branch).toBe('new-branch');
      expect(deps.sessionRepository.update).toHaveBeenCalledWith('session-3', { worktreeId: 'new-branch' });
      expect(deps.sessionRepository.save).not.toHaveBeenCalled();
      // gitRenameBranch should NOT have been called
      expect(mockGit.renameBranch).not.toHaveBeenCalled();
    });

    it('should handle detached HEAD state', async () => {
      const session = buildInternalWorktreeSession([], { worktreeId: 'main' });
      const onSessionUpdated = mock(() => {});
      deps = createMockDeps({
        getSession: mock(() => session),
        getSessionLifecycleCallbacks: () => ({ onSessionUpdated }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('session-1', '(detached)');

      expect(result.success).toBe(true);
      expect(session.worktreeId).toBe('(detached)');
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    });

    it('should return error when session not found', async () => {
      deps = createMockDeps({
        sessionRepository: createMockSessionRepository({
          findById: mock(() => Promise.resolve(null)),
        }),
      });
      service = new SessionMetadataService(deps);

      const result = await service.syncBranchFromGit('nonexistent', 'new-branch');

      expect(result.success).toBe(false);
      expect(result.error).toBe('session_not_found');
    });
  });
});
