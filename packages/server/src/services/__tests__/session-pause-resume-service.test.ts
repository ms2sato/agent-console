import { describe, it, expect, beforeEach, mock, spyOn } from 'bun:test';
import { SessionPauseResumeService, type SessionPauseResumeDeps } from '../session-pause-resume-service.js';
import { SessionSaveGate } from '../session-save-gate.js';
import { ActivationSupersededError } from '../worker-manager.js';
import type { InternalSession } from '../internal-types.js';
import type { InternalWorker, InternalAgentWorker, InternalTerminalWorker } from '../worker-types.js';
import type { PersistedSession } from '../../repositories/persisted-types.js';
import type { SessionRepository, SessionUpdateFields } from '../../repositories/session-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { initializeDatabase } from '../../database/connection.js';
import type { Session, AgentWorker, EmbeddedAgentWorker } from '@agent-console/shared';
import type { NotificationManager } from '../notifications/notification-manager.js';
import type { MessageService } from '../message-service.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import { SessionFolderUnavailableError, SessionOrphanedError, SessionPausingError, ServerStoppingError } from '../../lib/errors.js';
import { TemplateExpansionError } from '../../lib/template.js';
import type { FolderCheck } from '../../lib/folder-check.js';
import { rootLogger } from '../../lib/logger.js';
import {
  buildInternalAgentWorker,
  buildInternalTerminalWorker,
  buildInternalGitDiffWorker,
  buildInternalFileViewerWorker,
  buildInternalEmbeddedAgentWorker,
  buildInternalWorktreeSession,
  buildInternalQuickSession,
  buildPersistedWorktreeSession,
  buildPersistedQuickSession,
  buildPersistedAgentWorker,
  buildPersistedTerminalWorker,
  buildWorktreeSession,
  buildQuickSession,
} from '../../__tests__/utils/build-test-data.js';


// NotificationManager / MessageService are concrete classes with private
// fields, so a plain object implementing only the methods a test actually
// exercises cannot satisfy the class type structurally. Each helper types
// its parameter as `Partial<X>`, so every provided method name/signature is
// checked against the real class, and performs exactly one assertion inside
// the helper body to bridge the private-member gap.
function asNotificationManager(stub: Partial<NotificationManager>): NotificationManager {
  return stub as NotificationManager;
}

function asMessageService(stub: Partial<MessageService>): MessageService {
  return stub as MessageService;
}

// Minimal-but-valid public Worker fixtures. Production only ever reads
// `.id` / `.type` off these in the code paths exercised here (see
// resumeSession's activity-state collection loop); the remaining fields
// exist to satisfy the discriminated Worker union's required shape.
function buildAgentWorkerFixture(
  overrides: Partial<AgentWorker> & Pick<AgentWorker, 'id'>,
): AgentWorker {
  return {
    name: overrides.id,
    createdAt: '2024-01-01T00:00:00.000Z',
    type: 'agent',
    agentId: 'test-agent',
    activated: true,
    ...overrides,
  };
}

function buildEmbeddedAgentWorkerFixture(
  overrides: Partial<EmbeddedAgentWorker> & Pick<EmbeddedAgentWorker, 'id'>,
): EmbeddedAgentWorker {
  return {
    name: overrides.id,
    createdAt: '2024-01-01T00:00:00.000Z',
    type: 'embedded-agent',
    embeddedAgentId: 'def-1',
    activated: true,
    autoCompaction: true,
    reasoningEffort: null,
    hasParameterOverride: false,
    ...overrides,
  };
}

const PARTICIPANT_NAMES = ['timer', 'conditional-wakeup'] as const;

/**
 * Pause participants that append `<operation>:<name>:<sessionId>` to `calls`.
 * `throwOn` lists the names whose given operation throws after recording.
 */
function recordingParticipants(
  calls: string[],
  throwOn: { suspend?: readonly string[]; resume?: readonly string[] } = {},
): SessionPauseResumeDeps['getPauseParticipants'] {
  return () =>
    PARTICIPANT_NAMES.map((name) => [
      name,
      {
        suspend: (id: string) => {
          calls.push(`suspend:${name}:${id}`);
          if (throwOn.suspend?.includes(name)) throw new Error(`${name} suspend failed`);
        },
        resume: (id: string) => {
          calls.push(`resume:${name}:${id}`);
          if (throwOn.resume?.includes(name)) throw new Error(`${name} resume failed`);
        },
      },
    ] as const);
}

function createMockDeps(overrides?: Partial<SessionPauseResumeDeps>): SessionPauseResumeDeps {
  const sessions = new Map<string, InternalSession>();
  return {
    getSession: (id) => sessions.get(id),
    setSession: mock((id: string, session: InternalSession) => { sessions.set(id, session); }),
    deleteSession: mock((id: string) => { sessions.delete(id); }),
    sessionRepository: {
      findAll: mock(async () => []),
      findById: mock(async () => null),
      findByServerPid: mock(async () => []),
      save: mock(async () => {}),
      saveAll: mock(async () => {}),
      update: mock(async () => true),
      delete: mock(async () => {}),
      findPaused: mock(async () => []),
      findAllSessionRefs: mock(async () => []),
      restorePause: mock(async () => true),
      setPauseOrigin: mock(async () => true),
      findSessionRefsByRepositoryId: mock(async () => []),
    },
    workerManager: {
      killWorker: mock(async () => {}),
      restoreWorkersFromPersistence: mock((_workers: unknown[]) => new Map()),
      activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
      activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
    } satisfies SessionPauseResumeDeps['workerManager'],
    saveGate: new SessionSaveGate(),
    deactivateEmbeddedAgentWorker: mock(async () => {}),
    activateEmbeddedAgentWorker: mock(async () => {}),
    checkFolder: mock(async (): Promise<FolderCheck> => ({ outcome: 'ok' })),
    getRepositoryEnvVars: mock(async () => ({})),
    getPathResolverForSession: mock((_session: InternalSession) => new SessionDataPathResolver('/dummy', '/')),
    toPublicSession: mock((session: InternalSession): Session => {
      const base = {
        id: session.id,
        locationPath: session.locationPath,
        status: session.status,
        activationState: 'running' as const,
        createdAt: session.createdAt,
        workers: [],
      };
      return session.type === 'worktree'
        ? buildWorktreeSession({ ...base, repositoryId: session.repositoryId, worktreeId: session.worktreeId })
        : buildQuickSession(base);
    }),
    toPersistedSessionWithServerPid: mock((session: InternalSession, serverPid: number | null): PersistedSession => {
      const base = { id: session.id, locationPath: session.locationPath, createdAt: session.createdAt, workers: [], serverPid };
      return session.type === 'worktree'
        ? buildPersistedWorktreeSession({ ...base, repositoryId: session.repositoryId, worktreeId: session.worktreeId })
        : buildPersistedQuickSession(base);
    }),
    persistedToPublicSession: mock((p: PersistedSession): Session => {
      const base = {
        id: p.id,
        locationPath: p.locationPath,
        status: 'active' as const,
        activationState: 'hibernated' as const,
        createdAt: p.createdAt,
        workers: [],
        pausedAt: p.pausedAt,
      };
      return p.type === 'worktree'
        ? buildWorktreeSession({ ...base, repositoryId: p.repositoryId, worktreeId: p.worktreeId })
        : buildQuickSession(base);
    }),
    getWorkerActivityState: mock(() => undefined),
    getSessionLifecycleCallbacks: () => undefined,
    getWebSocketCallbacks: () => null,
    notificationManager: asNotificationManager({
      cleanupSession: mock(() => {}),
    }),
    messageService: asMessageService({
      clearSession: mock(() => {}),
    }),
    userRepository: null,
    resolveSpawnUsername: mock(async () => 'testuser'),
    startBranchWatching: async () => {},
    stopBranchWatching: () => {},
    getPauseParticipants: () => [],
    isPausing: () => false,
    flushDeferredNotifications: mock(async () => {}),
    getServerPid: () => 99999,
    hasSessionHookCommand: mock(() => false),
    runSessionHookCommand: mock(async () => undefined),
    appendRestoreBoundaryMarker: mock(async () => {}),
    ...overrides,
  };
}

describe('SessionPauseResumeService', () => {
  beforeEach(() => {
  });

  describe('pauseSession', () => {
    it('should return false if session is not found', async () => {
      const deps = createMockDeps();
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('non-existent', 'user');

      expect(result).toEqual({ paused: false });
    });

    it('should return false for quick sessions', async () => {
      const session = buildInternalQuickSession();
      const deps = createMockDeps({
        getSession: () => session,
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-2', 'user');

      expect(result).toEqual({ paused: false });
      expect(deps.runSessionHookCommand).not.toHaveBeenCalled();
    });

    it('should pause a worktree session successfully', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const gitDiffWorker = buildInternalGitDiffWorker({ id: 'w2' });
      const session = buildInternalWorktreeSession([agentWorker, gitDiffWorker]);

      const notifySessionPaused = mock(() => {});
      const onSessionPaused = mock(() => {});
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});

      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({
          notifySessionPaused,
          notifySessionDeleted: mock(() => {}),
          broadcastToApp: mock(() => {}),
          stopWorkerWatching,
        }),
        getSessionLifecycleCallbacks: () => ({ onSessionPaused }),
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-1', 'user');

      expect(result).toEqual({ paused: true });
      // WebSocket notification before killing
      expect(notifySessionPaused).toHaveBeenCalledWith('session-1');
      // Agent worker killed
      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      // git-diff worker's watch stopped, by worker
      expect(stopWorkerWatching).toHaveBeenCalledWith('session-1', 'w2');
      // Notification cleanup
      expect(deps.notificationManager!.cleanupSession).toHaveBeenCalledWith('session-1');
      // Message cleanup
      expect(deps.messageService.clearSession).toHaveBeenCalledWith('session-1');
      // Persisted with serverPid = null
      expect(deps.toPersistedSessionWithServerPid).toHaveBeenCalledWith(session, null);
      expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
      // Session removed from memory
      expect(deps.deleteSession).toHaveBeenCalled();
      // The captured object is tombstoned so a parked activation can tell a pause from a deletion.
      expect(session.endedBy).toBe('pause');
      // Lifecycle callback fired
      expect(onSessionPaused).toHaveBeenCalledTimes(1);
    });

    it('should pause a session with a file-viewer worker: stop its watch once, without killing or deactivating it', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const viewer = buildInternalFileViewerWorker({ id: 'w-fv' });
      const session = buildInternalWorktreeSession([agentWorker, viewer]);
      const deactivateEmbeddedAgentWorker = mock(async () => {});
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
        const deps = createMockDeps({
        getSession: () => session,
        deactivateEmbeddedAgentWorker,
        getWebSocketCallbacks: () => ({
          notifySessionPaused: mock(() => {}),
          notifySessionDeleted: mock(() => {}),
          broadcastToApp: mock(() => {}),
          stopWorkerWatching,
        }),
      });
      const service = new SessionPauseResumeService(deps);

      expect((await service.pauseSession('session-1', 'user')).paused).toBe(true);

      expect(stopWorkerWatching).toHaveBeenCalledTimes(1);
      expect(stopWorkerWatching).toHaveBeenCalledWith('session-1', 'w-fv');

      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      expect(deps.workerManager.killWorker).toHaveBeenCalledWith(agentWorker, 'session-1');
      expect(deactivateEmbeddedAgentWorker).not.toHaveBeenCalled();
    });

    it('should stop one watch per git-diff worker AND per file-viewer worker on pause', async () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ id: 'w1' }),
        buildInternalGitDiffWorker({ id: 'w2' }),
        buildInternalFileViewerWorker({ id: 'w3' }),
      ]);
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({
          notifySessionPaused: mock(() => {}),
          notifySessionDeleted: mock(() => {}),
          broadcastToApp: mock(() => {}),
          stopWorkerWatching,
        }),
      });

      await new SessionPauseResumeService(deps).pauseSession('session-1', 'user');

      expect(stopWorkerWatching.mock.calls).toEqual([
        ['session-1', 'w2'],
        ['session-1', 'w3'],
      ]);
    });

    it('should stop no worker watch for a session without a git-diff or file-viewer worker (the empty case)', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' }), buildInternalTerminalWorker({ id: 'w2' })]);
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({
          notifySessionPaused: mock(() => {}),
          notifySessionDeleted: mock(() => {}),
          broadcastToApp: mock(() => {}),
          stopWorkerWatching,
        }),
      });

      await new SessionPauseResumeService(deps).pauseSession('session-1', 'user');

      expect(stopWorkerWatching).not.toHaveBeenCalled();
    });

    it('should kill both agent and terminal workers', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
      const session = buildInternalWorktreeSession([agentWorker, terminalWorker]);

      const deps = createMockDeps({
        getSession: () => session,
      });
      const service = new SessionPauseResumeService(deps);

      await service.pauseSession('session-1', 'user');

      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(2);
    });

    it('should deactivate embedded-agent workers on pause (polarity guard)', async () => {
      const embeddedWorker = buildInternalEmbeddedAgentWorker({ id: 'w-emb' });
      const session = buildInternalWorktreeSession([embeddedWorker]);

      const deactivateEmbeddedAgentWorker = mock(async () => {});
      const deps = createMockDeps({
        getSession: () => session,
        deactivateEmbeddedAgentWorker,
      });
      const service = new SessionPauseResumeService(deps);

      await service.pauseSession('session-1', 'user');

      // Without this branch the subprocess leaks (killWorker no-ops on it).
      expect(deactivateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb');
      expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
    });
  });

  describe('schedule suspension on pause', () => {
    it('suspends every participant in registration order before notifying, stopping watchers, or killing any worker', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const calls: string[] = [];
      const deps = createMockDeps({
        getSession: () => session,
        getPauseParticipants: recordingParticipants(calls),
        stopBranchWatching: () => { calls.push('stopBranchWatching'); },
        getWebSocketCallbacks: () => ({
          notifySessionPaused: mock(() => { calls.push('notifySessionPaused'); }),
          notifySessionDeleted: mock(() => {}),
          broadcastToApp: mock(() => {}),
          stopWorkerWatching: mock(() => {}),
        }),
        workerManager: {
          killWorker: mock(async () => { calls.push('killWorker'); }),
          restoreWorkersFromPersistence: mock(() => new Map()),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.pauseSession('session-1', 'user');

      expect(calls.slice(0, 2)).toEqual(['suspend:timer:session-1', 'suspend:conditional-wakeup:session-1']);
      const lastSuspend = calls.indexOf('suspend:conditional-wakeup:session-1');
      expect(lastSuspend).toBeLessThan(calls.indexOf('killWorker'));
      expect(lastSuspend).toBeLessThan(calls.indexOf('notifySessionPaused'));
      expect(lastSuspend).toBeLessThan(calls.indexOf('stopBranchWatching'));
    });

    it('does not resume participants on a successful pause', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const calls: string[] = [];
      const deps = createMockDeps({ getSession: () => session, getPauseParticipants: recordingParticipants(calls) });
      const service = new SessionPauseResumeService(deps);

      await service.pauseSession('session-1', 'user');

      expect(calls.filter((c) => c.startsWith('resume:'))).toEqual([]);
    });

    it('keeps pausing when a participant suspend throws, and still runs the others', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const calls: string[] = [];
      const deps = createMockDeps({
        getSession: () => session,
        getPauseParticipants: recordingParticipants(calls, { suspend: ['timer'] }),
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.pauseSession('session-1', 'user')).resolves.toEqual({ paused: true });

      expect(calls).toEqual(['suspend:timer:session-1', 'suspend:conditional-wakeup:session-1']);
      expect(deps.workerManager.killWorker).toHaveBeenCalled();
    });

    it('resumes participants in registration order and rethrows when the save rejects and the session stays live', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const base = createMockDeps();
      const calls: string[] = [];
      const deps = createMockDeps({
        getSession: () => session,
        getPauseParticipants: recordingParticipants(calls),
        sessionRepository: {
          ...base.sessionRepository,
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.pauseSession('session-1', 'user')).rejects.toThrow('DB write failed');

      expect(calls).toEqual([
        'suspend:timer:session-1',
        'suspend:conditional-wakeup:session-1',
        'resume:timer:session-1',
        'resume:conditional-wakeup:session-1',
      ]);
    });

    // Passes on main (9c309d2b) once the gate module is present: nothing refused
    // saves there. It fails when the unseal on a failed pause save is removed.
    it('accepts saves of the session again when the pause save rejects', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const base = createMockDeps();
      const saveGate = new SessionSaveGate();
      const deps = createMockDeps({
        getSession: () => session,
        saveGate,
        sessionRepository: {
          ...base.sessionRepository,
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
      });

      await expect(new SessionPauseResumeService(deps).pauseSession('session-1', 'user')).rejects.toThrow('DB write failed');

      const save = mock(async () => {});
      await saveGate.track(session, save);
      expect(save).toHaveBeenCalledTimes(1);
    });

    // Holds with and without the seal reason: it fails if the pause seals with
    // the deletion's reason.
    it('refuses a later save of the paused session object as pausing', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const saveGate = new SessionSaveGate();
      const deps = createMockDeps({ getSession: () => session, saveGate });

      expect(await new SessionPauseResumeService(deps).pauseSession('session-1', 'user')).toEqual({ paused: true });

      await expect(saveGate.track(session, async () => {})).rejects.toBeInstanceOf(SessionPausingError);
    });

    it('still rethrows the pause failure when a participant resume throws during rollback', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const base = createMockDeps();
      const calls: string[] = [];
      const deps = createMockDeps({
        getSession: () => session,
        getPauseParticipants: recordingParticipants(calls, { resume: ['timer'] }),
        sessionRepository: {
          ...base.sessionRepository,
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
      });

      await expect(new SessionPauseResumeService(deps).pauseSession('session-1', 'user')).rejects.toThrow('DB write failed');

      expect(calls.slice(-2)).toEqual(['resume:timer:session-1', 'resume:conditional-wakeup:session-1']);
    });

    it('does not resume participants when a failure happens after the session has left memory', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      let inMemory = true;
      const calls: string[] = [];
      const deps = createMockDeps({
        getPauseParticipants: recordingParticipants(calls),
        getSession: () => (inMemory ? session : undefined),
        deleteSession: mock(() => { inMemory = false; }),
        getSessionLifecycleCallbacks: () => ({
          onSessionPaused: () => { throw new Error('callback failed'); },
        }),
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.pauseSession('session-1', 'user')).rejects.toThrow('callback failed');

      expect(calls.filter((c) => c.startsWith('resume:'))).toEqual([]);
    });

    it('does not suspend schedules for a quick session or an unknown session', async () => {
      const quick = buildInternalQuickSession();
      const calls: string[] = [];
      const quickDeps = createMockDeps({ getSession: () => quick, getPauseParticipants: recordingParticipants(calls) });
      await new SessionPauseResumeService(quickDeps).pauseSession('session-2', 'user');
      const missingDeps = createMockDeps({ getPauseParticipants: recordingParticipants(calls) });
      await new SessionPauseResumeService(missingDeps).pauseSession('nope', 'user');

      expect(calls).toEqual([]);
    });
  });

  describe('pause and resume commands', () => {
    function buildResumeDeps(
      overrides: Partial<SessionPauseResumeDeps> = {},
      persistedOverrides: Parameters<typeof buildPersistedWorktreeSession>[0] = {},
    ) {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'owner-1',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
        ...persistedOverrides,
      });
      return createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => new Map([['w1', agentWorker]])),
          activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
            worker.pty = {} as InternalAgentWorker['pty'];
            return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
          }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        toPublicSession: mock(() => buildWorktreeSession({ id: 'session-1' })),
        ...overrides,
      });
    }

    describe('what a resume that did not happen answers', () => {
      const START_FAILED = {
        name: 'SessionStartFailedError',
        statusCode: 500,
        code: 'session_start_failed',
        message: 'The session could not be started. See the server log.',
      };
      const BUSY = {
        name: 'SessionBusyError',
        statusCode: 409,
        code: 'session_busy',
        message: 'Another operation on this session is in progress. Try again shortly.',
      };

      function refusal() {
        return new TemplateExpansionError(
          'The value of extra contains a control character and cannot be used in the agent command.',
        );
      }

      function failingActivation(error: Error) {
        const base = buildResumeDeps();
        return buildResumeDeps({
          workerManager: {
            ...base.workerManager,
            activateAgentWorkerPty: mock(async () => { throw error; }),
          },
        });
      }

      function failingSave() {
        const base = buildResumeDeps();
        return buildResumeDeps({
          sessionRepository: {
            ...base.sessionRepository,
            save: mock(async () => { throw new Error('DB write failed at /secret/path'); }),
          },
        });
      }

      function expectRolledBack(deps: SessionPauseResumeDeps) {
        expect(deps.getSession('session-1')).toBeUndefined();
        expect(deps.sessionRepository.restorePause).toHaveBeenCalledWith('session-1', '2026-01-01T00:00:00.000Z', {
          pausedAt: '2026-01-01T00:00:00.000Z',
          origin: null,
        });
      }

      it('rethrows the refusal of the agent command as the same error object, after the rollback', async () => {
        const error = refusal();
        const deps = failingActivation(error);

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toBe(error);
        expectRolledBack(deps);
      });

      it('answers session_start_failed for another activation failure, with no text of the cause', async () => {
        const deps = failingActivation(new Error('spawn failed for /home/someone'));

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject(START_FAILED);
        expectRolledBack(deps);
      });

      it('answers session_start_failed when saving the resumed state fails', async () => {
        const deps = failingSave();

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject(START_FAILED);
        expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
        expectRolledBack(deps);
      });

      it('rolls back with no worker started when the repository environment cannot be read', async () => {
        const deps = buildResumeDeps({
          getRepositoryEnvVars: mock(async () => { throw new Error('env lookup failed'); }),
        });

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject(START_FAILED);
        expect(deps.workerManager.activateAgentWorkerPty).not.toHaveBeenCalled();
        expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
        expectRolledBack(deps);
      });

      it('rolls back with no worker started when the output path cannot be resolved', async () => {
        const deps = buildResumeDeps({
          getPathResolverForSession: mock(() => { throw new Error('no data path'); }),
        });

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject(START_FAILED);
        expect(deps.workerManager.activateAgentWorkerPty).not.toHaveBeenCalled();
        expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
        expectRolledBack(deps);
      });

      for (const holder of ['conversion', 'parameters'] as const) {
        it(`answers session_busy while the lifecycle lock is held for ${holder}`, async () => {
          const deps = buildResumeDeps();
          const service = new SessionPauseResumeService(deps);
          service.acquireLifecycleLock('session-1', holder);

          await expect(service.resumeSession('session-1')).rejects.toMatchObject(BUSY);
          expect(deps.workerManager.activateAgentWorkerPty).not.toHaveBeenCalled();
        });
      }

      it('refuses new spawns first, then stops every embedded agent of the session before it leaves memory', async () => {
        const first = buildInternalEmbeddedAgentWorker({ id: 'e-first' });
        const second = buildInternalEmbeddedAgentWorker({ id: 'e-second' });
        let session: InternalSession | undefined;
        const calls: string[] = [];
        const deps = buildResumeDeps({
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(
              () => new Map<string, InternalWorker>([['e-first', first], ['e-second', second]]),
            ),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          },
          getPathResolverForSession: mock(() => { throw new Error('no data path'); }),
          deactivateEmbeddedAgentWorker: mock(async (_sessionId: string, workerId: string) => {
            calls.push(`deactivate:${workerId}:${session?.endedBy}`);
          }),
        });
        const setSession = deps.setSession;
        deps.setSession = (id, value) => {
          session = value;
          setSession(id, value);
        };
        const deleteSession = deps.deleteSession;
        deps.deleteSession = (id) => {
          calls.push('delete-session');
          deleteSession(id);
        };

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject(START_FAILED);

        expect(calls).toEqual(['deactivate:e-first:pause', 'deactivate:e-second:pause', 'delete-session']);
      });

      it('still answers null when the row does not exist', async () => {
        const service = new SessionPauseResumeService(createMockDeps());

        expect(await service.resumeSession('session-1')).toBeNull();
      });

      for (const [label, build] of [
        ['the agent command is refused', () => failingActivation(refusal())],
        ['activation fails', () => failingActivation(new Error('boom'))],
        ['saving fails', () => failingSave()],
      ] as const) {
        it(`answers null to the lock holder's resume when ${label}`, async () => {
          const deps = build();

          expect(await new SessionPauseResumeService(deps).resumeAsLifecycleLockHolder('session-1')).toBeNull();
          expectRolledBack(deps);
        });
      }
    });

    it('runs the pause command once, after every worker is down and before the session is saved', async () => {
      const log: string[] = [];
      const session = buildInternalWorktreeSession(
        [buildInternalAgentWorker({ id: 'w1' }), buildInternalEmbeddedAgentWorker({ id: 'w-emb' })],
        { createdBy: 'owner-1' },
      );
      const base = createMockDeps();
      const runSessionHookCommand = mock(async () => {
        log.push('hook');
        return { success: true, output: 'stopped' };
      });
      const deps = createMockDeps({
        getSession: () => session,
        workerManager: {
          ...base.workerManager,
          killWorker: mock(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            log.push('kill-done');
          }),
        },
        deactivateEmbeddedAgentWorker: mock(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          log.push('deactivate-done');
        }),
        sessionRepository: {
          ...base.sessionRepository,
          save: mock(async () => {
            log.push('save');
          }),
        },
        resolveSpawnUsername: mock(async () => 'hook-user'),
        runSessionHookCommand,
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-1', 'user');

      expect(result).toEqual({ paused: true, pauseCommandResult: { success: true, output: 'stopped' } });
      expect(runSessionHookCommand).toHaveBeenCalledTimes(1);
      expect(runSessionHookCommand).toHaveBeenCalledWith('pause', session, 'hook-user', undefined);
      expect(deps.resolveSpawnUsername).toHaveBeenCalledWith('owner-1', deps.userRepository);
      expect(log.slice(0, 2).sort()).toEqual(['deactivate-done', 'kill-done']);
      expect(log.slice(2)).toEqual(['hook', 'save']);
    });

    // Issue #2333: the caller's own session id, when provided to
    // pauseSession, threads through to runSessionHookCommand as
    // provenance for the hook-command context (logged only).
    it('threads a provided callerSessionId to runSessionHookCommand', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const runSessionHookCommand = mock(async () => ({ success: true }));
      const deps = createMockDeps({
        getSession: () => session,
        runSessionHookCommand,
      });
      const service = new SessionPauseResumeService(deps);

      await service.pauseSession('session-1', 'user', 'caller-session-9');

      expect(runSessionHookCommand).toHaveBeenCalledWith(
        'pause',
        session,
        expect.anything(),
        'caller-session-9',
      );
    });

    it('still pauses and returns the result when the pause command fails', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const deps = createMockDeps({
        getSession: () => session,
        runSessionHookCommand: mock(async () => ({ success: false, error: 'exit 3' })),
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-1', 'user');

      expect(result).toEqual({ paused: true, pauseCommandResult: { success: false, error: 'exit 3' } });
      expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
      expect(deps.deleteSession).toHaveBeenCalled();
    });

    it('still pauses with a failed result when the pause command runner throws', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const deps = createMockDeps({
        getSession: () => session,
        runSessionHookCommand: mock(async () => {
          throw new Error('spawn exploded');
        }),
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-1', 'user');

      expect(result).toEqual({ paused: true, pauseCommandResult: { success: false, error: 'spawn exploded' } });
      expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
    });

    it('omits pauseCommandResult when no command ran', async () => {
      const session = buildInternalWorktreeSession([]);
      const deps = createMockDeps({ getSession: () => session });
      const service = new SessionPauseResumeService(deps);

      const result = await service.pauseSession('session-1', 'user');

      expect(result).toEqual({ paused: true });
      expect('pauseCommandResult' in result).toBe(false);
    });

    it('tells the caller the session is back, so its settings can be checked (Issue #2440)', async () => {
      const onSessionResumed = mock((_session: unknown) => {});
      const service = new SessionPauseResumeService({ ...buildResumeDeps(), onSessionResumed });

      await service.resumeSession('session-1');

      expect(onSessionResumed).toHaveBeenCalledTimes(1);
      expect(onSessionResumed.mock.calls[0]![0]).toMatchObject({ id: 'session-1' });
    });

    it('runs the resume command before any worker is activated, with the persisted owner', async () => {
      const log: string[] = [];
      const base = buildResumeDeps();
      const runSessionHookCommand = mock(async (..._args: unknown[]) => {
        log.push('hook');
        return { success: true, output: 'started' };
      });
      const deps = buildResumeDeps({
        workerManager: {
          ...base.workerManager,
          activateAgentWorkerPty: mock(async () => {
            log.push('activate');
            return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
          }),
        },
        setSession: mock(() => {
          log.push('setSession');
        }),
        resolveSpawnUsername: mock(async () => 'hook-user'),
        runSessionHookCommand,
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('session-1');

      expect(result?.resumeCommandResult).toEqual({ success: true, output: 'started' });
      expect(runSessionHookCommand).toHaveBeenCalledTimes(1);
      expect(runSessionHookCommand.mock.calls[0]).toEqual(['resume', expect.anything(), 'hook-user', undefined]);
      expect(deps.resolveSpawnUsername).toHaveBeenCalledWith('owner-1', deps.userRepository);
      expect(log).toEqual(['hook', 'setSession', 'activate']);
    });

    // Issue #2333: the caller's own session id, when provided to
    // resumeSession, threads through to runSessionHookCommand.
    it('threads a provided callerSessionId to runSessionHookCommand', async () => {
      const base = buildResumeDeps();
      const runSessionHookCommand = mock(async (..._args: unknown[]) => ({ success: true, output: 'started' }));
      const deps = buildResumeDeps({
        workerManager: base.workerManager,
        runSessionHookCommand,
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1', true, 'caller-session-9');

      expect(runSessionHookCommand.mock.calls[0]).toEqual(['resume', expect.anything(), expect.anything(), 'caller-session-9']);
    });

    it('puts the stored initiatedBy on the in-memory session (the next save writes it back)', async () => {
      const deps = buildResumeDeps({}, { createdBy: 'shared-1', initiatedBy: 'person-1' });
      const setSession = mock((_id: string, _session: unknown) => {});
      const service = new SessionPauseResumeService({ ...deps, setSession });

      await service.resumeSession('session-1', false);

      expect((setSession.mock.calls[0]![1] as { initiatedBy?: string }).initiatedBy).toBe('person-1');
    });

    it('does not run the resume command when runResumeCommand is false, and still activates the workers', async () => {
      const runSessionHookCommand = mock(async () => ({ success: true }));
      const deps = buildResumeDeps({ runSessionHookCommand });
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('session-1', false);

      expect(result).not.toBeNull();
      expect(result!.resumeCommandResult).toBeUndefined();
      expect(runSessionHookCommand).not.toHaveBeenCalled();
      expect(deps.workerManager.activateAgentWorkerPty).toHaveBeenCalledTimes(1);
      expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
    });

    // The service logger is a child created at import time, so the spy on
    // `rootLogger.child` is installed before a fresh import of the module.
    async function resumeWithRecordingLogger(hasCommand: boolean) {
      const infos: unknown[][] = [];
      const original = rootLogger.child.bind(rootLogger);
      const childSpy = spyOn(rootLogger, 'child').mockImplementation(((bindings: { service?: string }) => {
        const child = original(bindings);
        if (bindings?.service !== 'session-pause-resume') return child;
        return new Proxy(child, {
          get: (target, prop) => {
            if (prop === 'info') return (...args: unknown[]) => infos.push(args);
            return Reflect.get(target, prop);
          },
        });
      }) as unknown as typeof rootLogger.child);
      try {
        const fresh = await import(`../session-pause-resume-service.js?v=${Math.random()}`) as typeof import('../session-pause-resume-service.js');
        const deps = buildResumeDeps({ hasSessionHookCommand: mock(() => hasCommand) });
        const service = new fresh.SessionPauseResumeService(deps);
        const result = await service.resumeSession('session-1', false);
        expect(result).not.toBeNull();
        return infos.filter((args) => String(args[1]).includes('Skipping the resume command'));
      } finally {
        childSpy.mockRestore();
      }
    }

    it('logs one INFO line when the auto-resume skips a configured resume command', async () => {
      const skips = await resumeWithRecordingLogger(true);

      expect(skips).toHaveLength(1);
      expect(skips[0][0]).toMatchObject({ sessionId: 'session-1', reason: 'server-start' });
    });

    it('logs nothing when the auto-resume has no resume command to skip', async () => {
      expect(await resumeWithRecordingLogger(false)).toHaveLength(0);
    });

    for (const asked of [false, true]) {
      it(`a resume of a server pause runs the resume command only when asked (asked: ${asked})`, async () => {
        const runSessionHookCommand = mock(async () => ({ success: true }));
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          pausedOrigin: 'server',
        });
        const base = buildResumeDeps({ runSessionHookCommand });
        const service = new SessionPauseResumeService({
          ...base,
          sessionRepository: { ...base.sessionRepository, findById: mock(async () => persisted) },
        });

        expect(await service.resumeSessionPausedByServer('session-1', asked)).not.toBeNull();

        expect(runSessionHookCommand).toHaveBeenCalledTimes(asked ? 1 : 0);
      });
    }

    it('still resumes when the resume command fails or throws', async () => {
      for (const runSessionHookCommand of [
        mock(async () => ({ success: false, error: 'compose down' })),
        mock(async () => {
          throw new Error('boom');
        }),
      ]) {
        const deps = buildResumeDeps({ runSessionHookCommand });
        const service = new SessionPauseResumeService(deps);

        const result = await service.resumeSession('session-1');

        expect(result).not.toBeNull();
        expect(result!.resumeCommandResult?.success).toBe(false);
        expect(deps.workerManager.activateAgentWorkerPty).toHaveBeenCalledTimes(1);
        expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
      }
    });

    it('does not run the resume command for a session that is already active', async () => {
      const deps = createMockDeps({ getSession: () => buildInternalWorktreeSession() });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(deps.runSessionHookCommand).not.toHaveBeenCalled();
    });

    it('does not run the resume command when the resume is refused', async () => {
      const deps = buildResumeDeps({ checkFolder: mock(async (): Promise<FolderCheck> => ({ outcome: 'missing' })) });
      const service = new SessionPauseResumeService(deps);

      await expect(service.resumeSession('session-1')).rejects.toThrow(SessionFolderUnavailableError);
      expect(deps.runSessionHookCommand).not.toHaveBeenCalled();
    });

    it('does not run the resume command for a quick session', async () => {
      const persisted = buildPersistedQuickSession({ id: 'session-q', serverPid: null });
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
        },
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-q');

      expect(deps.runSessionHookCommand).not.toHaveBeenCalled();
    });
  });

  describe('resumeSession', () => {
    it('should return existing session if already active', async () => {
      const session = buildInternalWorktreeSession();
      const mockPublicSession = buildWorktreeSession({ id: 'session-1' });

      const deps = createMockDeps({
        getSession: () => session,
        toPublicSession: mock(() => mockPublicSession),
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('session-1');

      expect(result).toEqual({ session: mockPublicSession });
      // Should not touch DB
      expect(deps.runSessionHookCommand).not.toHaveBeenCalled();
      expect(deps.sessionRepository.findById).not.toHaveBeenCalled();
    });

    it('should return null if not found in database', async () => {
      const deps = createMockDeps();
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('non-existent');

      expect(result).toBeNull();
    });

    it('should throw SessionOrphanedError for sessions marked as orphaned', async () => {
      const persisted = buildPersistedWorktreeSession({
        id: 'session-orphan',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        recoveryState: 'orphaned',
        orphanedReason: 'path_resolution_failed',
      });
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
        },
      });
      const service = new SessionPauseResumeService(deps);

      // A typed error lets the route layer return 409 with a machine-readable
      // `session_orphaned` code instead of a generic 404.
      await expect(service.resumeSession('session-orphan')).rejects.toThrow(
        SessionOrphanedError
      );
      // Path existence must not even be checked for orphaned sessions.
      expect(deps.checkFolder).not.toHaveBeenCalled();
      // No session-mutating side effects must occur for orphaned sessions.
      expect(deps.workerManager.restoreWorkersFromPersistence).not.toHaveBeenCalled();
      expect(deps.setSession).not.toHaveBeenCalled();
      expect(deps.sessionRepository.update).not.toHaveBeenCalled();
      expect(deps.sessionRepository.restorePause).not.toHaveBeenCalled();
      expect(deps.sessionRepository.save).not.toHaveBeenCalled();
    });

    const unavailable = [
      {
        folder: { outcome: 'missing' } as FolderCheck,
        apiCode: 'session_folder_missing',
        message: "This session's folder was not found. Put it back, then resume again.",
      },
      {
        folder: { outcome: 'unknown', code: 'EACCES' } as FolderCheck,
        apiCode: 'session_folder_unreadable',
        message: "This session's folder could not be read (EACCES). Fix the access, then resume again.",
      },
    ];
    // Both kinds of paused row have the same shape: a person's pause and the start-up one.
    const pausedRows = [
      { pausedBy: 'a person', pid: null },
      { pausedBy: 'the server start', pid: undefined },
    ];
    for (const { folder, apiCode, message } of unavailable) {
      for (const { pausedBy, pid } of pausedRows) {
        it(`refuses a session paused by ${pausedBy} when the folder is ${folder.outcome}, changing nothing`, async () => {
          const persisted = buildPersistedWorktreeSession({
            id: 'session-1',
            serverPid: pid,
            pausedAt: '2026-01-01T00:00:00.000Z',
            workers: [buildPersistedAgentWorker({ id: 'w1', pid: null })],
          });
          const deps = createMockDeps({
            sessionRepository: {
              ...createMockDeps().sessionRepository,
              findById: mock(async () => persisted),
            },
            checkFolder: mock(async () => folder),
          });
          const service = new SessionPauseResumeService(deps);

          const error = await service.resumeSession('session-1').catch((e: unknown) => e);

          expect(error).toBeInstanceOf(SessionFolderUnavailableError);
          expect(error).toMatchObject({ statusCode: 409, code: apiCode, message, outcome: folder.outcome });
          expect(deps.workerManager.restoreWorkersFromPersistence).not.toHaveBeenCalled();
          expect(deps.setSession).not.toHaveBeenCalled();
          expect(deps.sessionRepository.save).not.toHaveBeenCalled();
          expect(deps.sessionRepository.update).not.toHaveBeenCalled();
          expect(deps.sessionRepository.restorePause).not.toHaveBeenCalled();
          expect(service.peekLifecycleLockHolder('session-1')).toBeUndefined();
        });
      }

      it(`answers null to the conversion's resume when the folder is ${folder.outcome}`, async () => {
        const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null });
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
          },
          checkFolder: mock(async () => folder),
        });
        const service = new SessionPauseResumeService(deps);

        expect(await service.resumeAsLifecycleLockHolder('session-1')).toBeNull();
      });
    }

    it('should activate the agent worker on resume without carrying any templateVars', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
      });
      const activate = mock(async (..._args: unknown[]) => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false }));
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => new Map([['w1', agentWorker]])),
          activateAgentWorkerPty: activate,
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        toPublicSession: mock(() => buildWorktreeSession({ id: 'session-1' })),
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(activate).toHaveBeenCalledTimes(1);
      const options = activate.mock.calls[0][1] as { context: Record<string, unknown> };
      expect(options.context.templateVars).toBeUndefined();
      expect('templateVars' in options.context).toBe(false);
    });

    // The activation context carries the session object that resume put in the
    // registry (the one handed to setSession), so activation can recheck at spawn
    // time that the session is still that object. Identity (toBe), not equality.
    it('hands the registered session object to both PTY activations on resume', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
      const restoredWorkers = new Map<string, InternalWorker>([
        ['w1', agentWorker],
        ['w2', terminalWorker],
      ]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [
          buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' }),
          buildPersistedTerminalWorker({ id: 'w2' }),
        ],
      });

      const activateAgent = mock(async (_worker: unknown, _params: { session: InternalSession }) => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false }));
      const activateTerminal = mock(async (_worker: unknown, _params: { session: InternalSession }) => ({ spawned: true }));
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: activateAgent,
          activateTerminalWorkerPty: activateTerminal,
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      const setSessionMock = deps.setSession as ReturnType<typeof mock>;
      expect(setSessionMock).toHaveBeenCalledTimes(1);
      const registered = setSessionMock.mock.calls[0][1];
      expect(deps.getSession('session-1')).toBe(registered);
      expect(activateAgent).toHaveBeenCalledTimes(1);
      expect(activateAgent.mock.calls[0][1].session).toBe(registered);
      expect(activateTerminal).toHaveBeenCalledTimes(1);
      expect(activateTerminal.mock.calls[0][1].session).toBe(registered);
    });

    it('should resume a paused session successfully', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
      });

      const onSessionResumed = mock(() => {});
      const mockPublicSession = buildWorktreeSession({
        id: 'session-1',
        workers: [buildAgentWorkerFixture({ id: 'w1' })],
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        toPublicSession: mock(() => mockPublicSession),
        getSessionLifecycleCallbacks: () => ({ onSessionResumed }),
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('session-1');

      expect(result).toEqual({ session: mockPublicSession });
      // Workers restored from persistence
      expect(deps.workerManager.restoreWorkersFromPersistence).toHaveBeenCalledTimes(1);
      // Agent worker PTY activated
      expect(deps.workerManager.activateAgentWorkerPty).toHaveBeenCalledTimes(1);
      // Session added to memory
      expect(deps.setSession).toHaveBeenCalled();
      // Full session persisted (writes serverPid, cleared pausedAt, and
      // every worker's revived pid) via toPersistedSessionWithServerPid +
      // sessionRepository.save, instead of the narrower sessionRepository.update.
      expect(deps.toPersistedSessionWithServerPid).toHaveBeenCalledWith(expect.anything(), 99999);
      expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
      // Lifecycle callback fired
      expect(onSessionResumed).toHaveBeenCalledTimes(1);
    });

    // Issue #1299 AC required test #3: resume maps to explicit 'continue',
    // NOT 'system'. A worker eligible for initial-prompt delivery whose
    // prompt was never delivered still must NOT redeliver on resume --
    // mapping resume to 'system' would (wrongly) redeliver here, since
    // 'system' falls back to 'deliver-initial-prompt' under obligation.
    // 'continue' is honored unconditionally, so resume must always continue.
    it("resumes an agent worker with an undelivered initial-prompt obligation as 'continue', never redelivering [POLARITY]", async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1', deliverInitialPromptOnActivation: true });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent', deliverInitialPromptOnActivation: true })],
        initialPrompt: 'Please summarize the repo',
        initialPromptDelivered: false,
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      const result = await service.resumeSession('session-1');

      expect(result).not.toBeNull();
      expect(deps.workerManager.activateAgentWorkerPty).toHaveBeenCalledTimes(1);
      const params = (deps.workerManager.activateAgentWorkerPty as ReturnType<typeof mock>).mock.calls[0][1];
      expect(params.startupIntent).toBe('continue');
    });

    it('should include embedded-agent worker activity states in the onSessionResumed callback', async () => {
      const embeddedWorker = buildInternalEmbeddedAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', embeddedWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [],
      });

      const onSessionResumed = mock(() => {});
      const mockPublicSession = buildWorktreeSession({
        id: 'session-1',
        workers: [buildEmbeddedAgentWorkerFixture({ id: 'w1' })],
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        toPublicSession: mock(() => mockPublicSession),
        getWorkerActivityState: mock((sessionId: string, workerId: string) =>
          sessionId === 'session-1' && workerId === 'w1' ? 'active' : undefined
        ),
        getSessionLifecycleCallbacks: () => ({ onSessionResumed }),
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(onSessionResumed).toHaveBeenCalledWith(
        mockPublicSession,
        [{ sessionId: 'session-1', workerId: 'w1', activityState: 'active' }]
      );
    });

    it('should prevent concurrent resume attempts for the same session', async () => {
      const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null, pausedAt: '2026-01-01T00:00:00.000Z' });

      // Create a slow resume that we can control
      let resolveResume: () => void;
      const slowPromise = new Promise<void>((resolve) => { resolveResume = resolve; });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => {
            await slowPromise;
            return persisted;
          }),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => new Map()),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      // Start first resume (will be blocked)
      const resume1 = service.resumeSession('session-1');

      // Second resume is rejected immediately by the concurrency guard
      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_busy' });

      // Unblock first resume
      resolveResume!();
      await resume1;
    });

    describe('[Issue #2390] shared lifecycle lock with an ownership conversion', () => {
      it('rejects an ordinary resume immediately (no wait) while a conversion holds the lock', async () => {
        const deps = createMockDeps();
        const service = new SessionPauseResumeService(deps);
        expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(true);

        // Resolved synchronously (well within a macrotask): a guarded resume that
        // waited for the conversion to finish would still be pending here.
        const resultPromise = service.resumeSession('session-1');
        const raceOutcome = await Promise.race([
          resultPromise.then(() => 'settled' as const, () => 'settled' as const),
          new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 20)),
        ]);
        expect(raceOutcome).toBe('settled');
        await expect(resultPromise).rejects.toMatchObject({ code: 'session_busy' });
        // `sessionRepository.findById` is only reached once the guard clears --
        // a rejection that had actually started the resume would have called it.
        expect(deps.sessionRepository.findById).not.toHaveBeenCalled();
      });

      it('still rejects a second concurrent ordinary resume when neither holds a conversion lock (unchanged)', async () => {
        const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null, pausedAt: '2026-01-01T00:00:00.000Z' });
        let resolveResume!: () => void;
        const slowPromise = new Promise<void>((resolve) => { resolveResume = resolve; });
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => {
              await slowPromise;
              return persisted;
            }),
          },
        });
        const service = new SessionPauseResumeService(deps);

        const resume1 = service.resumeSession('session-1');
        await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_busy' });
        expect(service.peekLifecycleLockHolder('session-1')).toBe('resume');

        resolveResume();
        await resume1;
        expect(service.peekLifecycleLockHolder('session-1')).toBeUndefined();
      });

      it(
        'rejects an external resume even when the session still looks live in memory, while a ' +
          'conversion holds the lock -- the in-memory early return must not be mistaken for a ' +
          "safe, already-resumed session (pauseSession's DB save happens before it removes the " +
          'session from memory, so this window is real)',
        async () => {
          const deps = createMockDeps();
          const service = new SessionPauseResumeService(deps);
          const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
          deps.setSession('session-1', session);
          expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(true);

          await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_busy' });
          expect(deps.sessionRepository.findById).not.toHaveBeenCalled();
        },
      );
    });

    describe('deletion holder of the lifecycle lock', () => {
      it('is reference-counted: shared by deletions, freed by the last release, exclusive against the others', () => {
        const service = new SessionPauseResumeService(createMockDeps());

        expect(service.acquireDeletionLock('session-1')).toBe(true);
        expect(service.acquireDeletionLock('session-1')).toBe(true);
        expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(false);
        expect(service.acquireLifecycleLock('session-1', 'resume')).toBe(false);

        service.releaseDeletionLock('session-1');
        expect(service.peekLifecycleLockHolder('session-1')).toBe('deletion');
        service.releaseDeletionLock('session-1');
        expect(service.peekLifecycleLockHolder('session-1')).toBeUndefined();
      });

      for (const holder of ['resume', 'conversion'] as const) {
        it(`is refused while '${holder}' holds the lock, and releasing it leaves that hold alone`, () => {
          const service = new SessionPauseResumeService(createMockDeps());
          expect(service.acquireLifecycleLock('session-1', holder)).toBe(true);

          expect(service.acquireDeletionLock('session-1')).toBe(false);
          service.releaseDeletionLock('session-1');

          expect(service.peekLifecycleLockHolder('session-1')).toBe(holder);
        });
      }
    });

    describe('schedule re-arm on resume', () => {
      function resumableDeps(overrides?: Partial<SessionPauseResumeDeps>) {
        const agentWorker = buildInternalAgentWorker({ id: 'w1' });
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
        });
        const base = createMockDeps();
        return createMockDeps({
          sessionRepository: {
            ...base.sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => new Map([['w1', agentWorker]])),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          ...overrides,
        });
      }

      // The flush is void-forwarded: the resume request returns before it settles,
      // and the re-arm runs in its `finally`. Let those microtasks run.
      const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

      it('resumes every participant in registration order, after onSessionResumed and the flush', async () => {
        const calls: string[] = [];
        const deps = resumableDeps({
          getSessionLifecycleCallbacks: () => ({ onSessionResumed: () => { calls.push('onSessionResumed'); } }),
          getPauseParticipants: recordingParticipants(calls),
          flushDeferredNotifications: mock(async (id: string) => { calls.push(`flush:${id}`); }),
        });

        const result = await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(result).not.toBeNull();
        expect(calls).toEqual([
          'onSessionResumed',
          'flush:session-1',
          'resume:timer:session-1',
          'resume:conditional-wakeup:session-1',
        ]);
      });

      it('hands the flush the pause time the persisted row carried', async () => {
        const flush = mock(async (_id: string, _pausedAt?: string | null) => {});
        const deps = resumableDeps({ flushDeferredNotifications: flush });

        await new SessionPauseResumeService(deps).resumeSession('session-1');

        expect(flush).toHaveBeenCalledTimes(1);
        expect(flush.mock.calls[0]).toEqual(['session-1', '2026-01-01T00:00:00.000Z']);
      });

      it('does not re-arm participants until the flush has settled, and does not make the resume wait for it', async () => {
        const calls: string[] = [];
        let finishFlush!: () => void;
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          flushDeferredNotifications: mock(() => new Promise<void>((resolve) => { finishFlush = resolve; })),
        });

        const result = await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(result).not.toBeNull();
        expect(calls).toEqual([]);

        finishFlush();
        await settle();
        expect(calls).toEqual(['resume:timer:session-1', 'resume:conditional-wakeup:session-1']);
      });

      it('re-arms participants even when the flush rejects', async () => {
        const calls: string[] = [];
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          flushDeferredNotifications: mock(async () => { throw new Error('flush failed'); }),
        });

        const result = await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(result).not.toBeNull();
        expect(calls).toEqual(['resume:timer:session-1', 'resume:conditional-wakeup:session-1']);
      });

      it('does not re-arm participants when a pause began during the flush', async () => {
        const calls: string[] = [];
        let pausing = false;
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          isPausing: () => pausing,
          flushDeferredNotifications: mock(async () => { pausing = true; }),
        });

        await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(calls).toEqual([]);
      });

      it('does not re-arm participants when the session left memory during the flush', async () => {
        const calls: string[] = [];
        let live = true;
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          flushDeferredNotifications: mock(async () => { live = false; }),
        });
        const getSession = deps.getSession;
        deps.getSession = (id) => (live ? getSession(id) : undefined);

        await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(calls).toEqual([]);
      });

      it('returns the resumed session and still runs the others when a participant resume throws', async () => {
        const calls: string[] = [];
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls, { resume: ['timer'] }),
        });

        const result = await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(result).not.toBeNull();
        expect(calls).toEqual(['resume:timer:session-1', 'resume:conditional-wakeup:session-1']);
      });

      it('never resumes participants when PTY activation fails', async () => {
        const calls: string[] = [];
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => new Map([['w1', buildInternalAgentWorker({ id: 'w1' })]])),
            activateAgentWorkerPty: mock(async () => { throw new Error('PTY activation failed'); }),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
        });

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
        await settle();

        expect(calls).toEqual([]);
        expect(deps.flushDeferredNotifications).not.toHaveBeenCalled();
      });

      it('never resumes participants when persistence fails after activation (rollback)', async () => {
        const base = resumableDeps();
        const calls: string[] = [];
        const deps = resumableDeps({
          getPauseParticipants: recordingParticipants(calls),
          sessionRepository: {
            ...base.sessionRepository,
            save: mock(async () => { throw new Error('DB write failed'); }),
          },
        });

        await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
        await settle();

        expect(calls).toEqual([]);
        expect(deps.flushDeferredNotifications).not.toHaveBeenCalled();
      });

      it('does not resume participants when the session was already active', async () => {
        const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
        const calls: string[] = [];
        const deps = createMockDeps({ getSession: () => session, getPauseParticipants: recordingParticipants(calls) });

        await new SessionPauseResumeService(deps).resumeSession('session-1');
        await settle();

        expect(calls).toEqual([]);
        expect(deps.flushDeferredNotifications).not.toHaveBeenCalled();
      });
    });

    it('should roll back on PTY activation failure', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => { throw new Error('PTY activation failed'); }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
      // Session removed from memory
      expect(deps.deleteSession).toHaveBeenCalledWith('session-1');
      // Paused state restored in DB
      expect(deps.sessionRepository.restorePause).toHaveBeenCalledWith('session-1', '2026-01-01T00:00:00.000Z', {
        pausedAt: '2026-01-01T00:00:00.000Z',
        origin: null,
      });
    });

    it('should roll back on DB persistence failure after successful PTY activation', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
          // The success-path DB write is now sessionRepository.save (full
          // session persist), not sessionRepository.update -- throw there
          // to reach the rollback branch.
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
            worker.pty = {} as InternalAgentWorker['pty'];
            return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
          }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
      // Workers killed on rollback
      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      // Session removed from memory
      expect(deps.deleteSession).toHaveBeenCalledWith('session-1');
      // Paused state restored via the rollback's own sessionRepository.update call
      expect(deps.sessionRepository.restorePause).toHaveBeenCalledWith('session-1', '2026-01-01T00:00:00.000Z', {
        pausedAt: '2026-01-01T00:00:00.000Z',
        origin: null,
      });
    });

    it('stops the terminal of a worker a restart took over, along with the others, when the resume rolls back', async () => {
      const replaced = buildInternalAgentWorker({ id: 'w1' });
      const other = buildInternalAgentWorker({ id: 'w2' });
      const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null });
      const killWorker = mock(async () => {});
      const appendRestoreBoundaryMarker = mock(async () => {});
      const deps = createMockDeps({
        appendRestoreBoundaryMarker,
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
        workerManager: {
          killWorker,
          restoreWorkersFromPersistence: mock(() => new Map([['w1', replaced], ['w2', other]])),
          activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
            worker.pty = {} as InternalAgentWorker['pty'];
            if (worker === replaced) throw new ActivationSupersededError();
            return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
          }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });

      await expect(new SessionPauseResumeService(deps).resumeSession('session-1'))
        .rejects.toMatchObject({ code: 'session_start_failed' });

      expect(appendRestoreBoundaryMarker.mock.calls).toHaveLength(1);
      expect(killWorker.mock.calls as unknown[][]).toEqual([[replaced, 'session-1'], [other, 'session-1']]);
    });

    // Both rollback paths restore the row through the save gate. `failingStep`
    // makes the resume take one path or the other.
    describe.each([
      { failingStep: 'PTY activation' as const },
      { failingStep: 'the resumed-state save' as const },
    ])('rollback after $failingStep fails: the save gate', ({ failingStep }) => {
      function setupFailingResume() {
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          workers: [buildPersistedAgentWorker({ id: 'w1' })],
          serverPid: null,
          pausedAt: '2024-01-01T00:00:00.000Z',
        });
        const writes: string[] = [];
        const saveGate = new SessionSaveGate();
        const deps = createMockDeps({
          saveGate,
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            save: mock(async () => {
              if (failingStep === 'the resumed-state save') throw new Error('DB write failed');
            }),
            restorePause: mock(async () => {
              writes.push('paused state');
              return true;
            }),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(
              () => new Map<string, InternalWorker>([['w1', buildInternalAgentWorker({ id: 'w1' })]]),
            ),
            activateAgentWorkerPty: mock(async () => {
              if (failingStep === 'PTY activation') throw new Error('PTY activation failed');
              return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
            }),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          },
        });
        const resumedObject = () => (deps.setSession as ReturnType<typeof mock>).mock.calls[0]![1] as InternalSession;
        return { service: new SessionPauseResumeService(deps), deps, saveGate, writes, resumedObject };
      }

      it('writes the paused state only after a save in flight has settled', async () => {
        const { service, deps, saveGate, writes, resumedObject } = setupFailingResume();
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let exitSave: Promise<void> | undefined;
        (deps.setSession as ReturnType<typeof mock>).mockImplementation((_id: string, session: InternalSession) => {
          exitSave = saveGate.track(session, async () => {
            await released;
            writes.push('exit save');
          });
        });

        const resuming = service.resumeSession('session-1').catch((error: unknown) => error);
        await Bun.sleep(20);
        release();

        expect(await resuming).toMatchObject({ code: 'session_start_failed' });
        await exitSave;
        expect(resumedObject().id).toBe('session-1');
        expect(writes).toEqual(['exit save', 'paused state']);
      });

      it('refuses a save requested after the rollback', async () => {
        const { service, saveGate, resumedObject } = setupFailingResume();

        await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });

        const run = mock(async () => {});
        await expect(saveGate.track(resumedObject(), run)).rejects.toBeInstanceOf(SessionPausingError);
        expect(run).not.toHaveBeenCalled();
      });

      it('completes and restores the paused state when no save is in flight', async () => {
        const { service, writes } = setupFailingResume();

        await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });

        expect(writes).toEqual(['paused state']);
      });
    });

    // Issue #769: paused-session resume is a "revived" PTY activation path,
    // so the worker's outputOffset must be seeded from the persisted output
    // file size. The contract is enforced by passing `revived: true` to the
    // worker-manager activation methods, which then read the file size before
    // spawning the PTY. See docs/design/websocket-protocol.md "Output offset
    // semantics".
    // Issue #1264 follow-up (CodeRabbit finding on PR #1276): an embedded-agent
    // worker auto-activated by the revival hook must be torn down on rollback,
    // just like PTY workers are. Otherwise its subprocess/MCP token leaks and a
    // future resume attempt spawns a second, orphaned subprocess for the same
    // worker.
    it('should deactivate an auto-activated embedded-agent worker on PTY activation failure', async () => {
      const embeddedWorker = buildInternalEmbeddedAgentWorker({
        id: 'w-emb',
        deliverInitialPromptOnActivation: true,
      });
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      // Insertion order matters: the embedded-agent worker must be restored
      // (and successfully activated) BEFORE the PTY worker whose activation
      // throws, reproducing the exact leak scenario.
      const restoredWorkers = new Map<string, InternalWorker>([
        ['w-emb', embeddedWorker],
        ['w1', agentWorker],
      ]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        initialPrompt: 'Please summarize the repo',
        initialPromptDelivered: false,
      });

      // Ordering tracker: deactivateEmbeddedAgentWorker looks up the session
      // via getSession, so it MUST run before deleteSession removes it from
      // memory — otherwise it would silently no-op on an already-gone
      // session. Record call order to lock this in.
      const callOrder: string[] = [];
      const activateEmbeddedAgentWorker = mock(async () => {});
      const deactivateEmbeddedAgentWorker = mock(async () => {
        callOrder.push('deactivateEmbeddedAgentWorker');
      });
      const deps = createMockDeps({
        deleteSession: mock((_sessionId: string) => {
          callOrder.push('deleteSession');
        }),
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => { throw new Error('PTY activation failed'); }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        activateEmbeddedAgentWorker,
        deactivateEmbeddedAgentWorker,
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
      // The embedded-agent worker activated successfully before the PTY
      // worker's activation threw.
      expect(activateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb');
      // It must be deactivated during rollback so its subprocess/MCP token
      // isn't leaked. This is the assertion that fails without the fix.
      expect(deactivateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb');
      // Existing rollback behavior preserved.
      expect(deps.deleteSession).toHaveBeenCalledWith('session-1');
      // Ordering: deactivate must happen BEFORE deleteSession, or the worker
      // lookup inside deactivateEmbeddedAgentWorker would silently no-op on
      // an already-removed session.
      expect(callOrder).toEqual(['deactivateEmbeddedAgentWorker', 'deleteSession']);
    });

    it('should deactivate an auto-activated embedded-agent worker on DB persistence failure after successful activation', async () => {
      const embeddedWorker = buildInternalEmbeddedAgentWorker({
        id: 'w-emb',
        deliverInitialPromptOnActivation: true,
      });
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map<string, InternalWorker>([
        ['w-emb', embeddedWorker],
        ['w1', agentWorker],
      ]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        initialPrompt: 'Please summarize the repo',
        initialPromptDelivered: false,
      });

      const activateEmbeddedAgentWorker = mock(async () => {});
      const deactivateEmbeddedAgentWorker = mock(async () => {});

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
          // The success-path DB write is now sessionRepository.save (full
          // session persist), not sessionRepository.update -- throw there
          // to reach the rollback branch.
          save: mock(async () => { throw new Error('DB write failed'); }),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
            worker.pty = {} as InternalAgentWorker['pty'];
            return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
          }),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
        activateEmbeddedAgentWorker,
        deactivateEmbeddedAgentWorker,
      });
      const service = new SessionPauseResumeService(deps);

      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_start_failed' });
      expect(deactivateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb');
      // PTY worker cleanup preserved.
      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      expect(deps.deleteSession).toHaveBeenCalledWith('session-1');
    });

    it('should pass revived: true when activating agent worker on resume', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
      });

      // Cast to two-arg signature so the mock's `calls[0][1]` is typed as the
      // params record. Bun's `mock(async () => {})` infers `args: []`, which
      // would otherwise make `[1]` a tuple-out-of-range type error (TS2493).
      const activateAgentMock = mock(
        async (_worker: unknown, _params: { revived: boolean }) => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false }),
      );
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: activateAgentMock,
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(activateAgentMock).toHaveBeenCalledTimes(1);
      expect(activateAgentMock.mock.calls[0][1].revived).toBe(true);
    });

    it('should pass revived: true when activating terminal worker on resume', async () => {
      const terminalWorker = buildInternalTerminalWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', terminalWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedTerminalWorker({ id: 'w1' })],
      });

      const activateTerminalMock = mock(
        async (_worker: unknown, _params: { revived: boolean }) => ({ spawned: true }),
      );
      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: activateTerminalMock,
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(activateTerminalMock).toHaveBeenCalledTimes(1);
      expect(activateTerminalMock.mock.calls[0][1].revived).toBe(true);
    });

    // initialPromptDelivered must survive resume/restart so the
    // embedded-agent worker's re-fire guard (`if (session.initialPromptDelivered)
    // return;`) still holds after the session is reloaded from the database.
    it('should preserve initialPromptDelivered when resuming a session', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', agentWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        initialPromptDelivered: true,
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
      });

      const setSessionMock = mock((_id: string, _session: InternalSession) => {});
      const deps = createMockDeps({
        setSession: setSessionMock,
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(setSessionMock).toHaveBeenCalledTimes(1);
      const [, internalSession] = setSessionMock.mock.calls[0];
      expect(internalSession.initialPromptDelivered).toBe(true);
    });

    it('should restore terminal workers during resume', async () => {
      const terminalWorker = buildInternalTerminalWorker({ id: 'w1' });
      const restoredWorkers = new Map([['w1', terminalWorker]]);
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedTerminalWorker({ id: 'w1' })],
      });

      const deps = createMockDeps({
        sessionRepository: {
          ...createMockDeps().sessionRepository,
          findById: mock(async () => persisted),
          update: mock(async () => true),
        },
        workerManager: {
          killWorker: mock(async () => {}),
          restoreWorkersFromPersistence: mock(() => restoredWorkers),
          activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
          activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
        } satisfies SessionPauseResumeDeps['workerManager'],
      });
      const service = new SessionPauseResumeService(deps);

      await service.resumeSession('session-1');

      expect(deps.workerManager.activateTerminalWorkerPty).toHaveBeenCalledTimes(1);
    });

    describe('Issue #1344: revived PTY pids are persisted, restore-boundary marker is appended', () => {
      // Mutation: reverting the fix (sessionRepository.update instead of
      // toPersistedSessionWithServerPid + sessionRepository.save) makes this
      // fail -- the toPersistedSessionWithServerPid spy is never called, so
      // `.mock.calls[0]` is empty and this assertion throws before it can
      // read `.pty.pid`.
      it('persists the InternalSession with the revived worker pid, not the stale persisted pid', async () => {
        const agentWorker = buildInternalAgentWorker({ id: 'w1' });
        const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
        const restoredWorkers = new Map<string, InternalWorker>([
          ['w1', agentWorker],
          ['w2', terminalWorker],
        ]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          workers: [
            // Stale pid from before the server restart -- the dead process
            // this Issue is about. The fix must overwrite this, not keep it.
            buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent', pid: 11111 }),
            buildPersistedTerminalWorker({ id: 'w2', pid: 22222 }),
          ],
        });

        const NEW_AGENT_PID = 33333;
        const NEW_TERMINAL_PID = 44444;
        // Spy that delegates to the default mock's own mapping logic, so
        // this test observes exactly what the service passed in as its
        // first argument (the live InternalSession, post-activation)
        // without re-implementing the InternalSession -> PersistedSession
        // mapping here.
        const defaultToPersistedSessionWithServerPid = createMockDeps().toPersistedSessionWithServerPid;
        const toPersistedSessionWithServerPid = mock(
          (session: InternalSession, serverPid: number | null) =>
            defaultToPersistedSessionWithServerPid(session, serverPid),
        );
        const save = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
            save,
          },
          toPersistedSessionWithServerPid,
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            // Simulate real PTY activation: assigns a freshly-spawned PTY
            // (with a new pid) onto the worker object in place, exactly as
            // `activateAgentWorkerPty` / `activateTerminalWorkerPty` do.
            activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
              worker.pty = { pid: NEW_AGENT_PID } as InternalAgentWorker['pty'];
              return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
            }),
            activateTerminalWorkerPty: mock(async (worker: InternalTerminalWorker) => {
              worker.pty = { pid: NEW_TERMINAL_PID } as InternalTerminalWorker['pty'];
              return { spawned: true };
            }),
          } satisfies SessionPauseResumeDeps['workerManager'],
        });
        const service = new SessionPauseResumeService(deps);

        const result = await service.resumeSession('session-1');

        expect(result).not.toBeNull();
        expect(toPersistedSessionWithServerPid).toHaveBeenCalledTimes(1);
        const [persistedInternalSession] = toPersistedSessionWithServerPid.mock.calls[0];
        const persistedAgent = persistedInternalSession.workers.get('w1') as InternalAgentWorker;
        const persistedTerminal = persistedInternalSession.workers.get('w2') as InternalTerminalWorker;
        expect(persistedAgent.pty?.pid).toBe(NEW_AGENT_PID);
        expect(persistedTerminal.pty?.pid).toBe(NEW_TERMINAL_PID);
        expect(save).toHaveBeenCalledTimes(1);
      });

      // Mutation: calling the marker inside the embedded-agent or git-diff
      // branches (or omitting it from either PTY branch) changes this call
      // count and/or which workers it names.
      it('appends the restore-boundary marker exactly once per PTY worker, never for embedded-agent or git-diff workers', async () => {
        const agentWorker = buildInternalAgentWorker({ id: 'w1' });
        const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
        const embeddedWorker = buildInternalEmbeddedAgentWorker({ id: 'w3' });
        const gitDiffWorker = buildInternalGitDiffWorker({ id: 'w4' });
        const restoredWorkers = new Map<string, InternalWorker>([
          ['w1', agentWorker],
          ['w2', terminalWorker],
          ['w3', embeddedWorker],
          ['w4', gitDiffWorker],
        ]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
        });

        const appendRestoreBoundaryMarker = mock(async (_worker: InternalWorker) => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          appendRestoreBoundaryMarker,
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(appendRestoreBoundaryMarker).toHaveBeenCalledTimes(2);
        const notifiedWorkerIds = appendRestoreBoundaryMarker.mock.calls.map((call) => call[0].id);
        expect(notifiedWorkerIds.sort()).toEqual(['w1', 'w2']);
      });

      it('tells the marker a fresh conversation started only for the worker whose activation reports one', async () => {
        const converted = buildInternalAgentWorker({ id: 'w-converted', sdkSessionId: FRESH_START_SDK_SESSION_ID });
        const ordinary = buildInternalAgentWorker({ id: 'w-ordinary', sdkSessionId: 'conversation-1' });
        const restoredWorkers = new Map<string, InternalWorker>([
          ['w-converted', converted],
          ['w-ordinary', ordinary],
        ]);
        const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null, pausedAt: '2026-01-01T00:00:00.000Z' });
        const appendRestoreBoundaryMarker = mock(async (_worker: InternalWorker, _s: string, _r: SessionDataPathResolver, _d: Date, _fresh?: boolean) => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          appendRestoreBoundaryMarker,
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            // The real activation replaces the sentinel with a minted id and reports it; mimic that.
            activateAgentWorkerPty: mock(async (worker: InternalAgentWorker) => {
              if (worker.sdkSessionId !== FRESH_START_SDK_SESSION_ID) return { spawned: true, startedNewConversation: false, initialPromptAttached: false };
              worker.sdkSessionId = 'minted-id';
              return { spawned: true, startedNewConversation: true, initialPromptAttached: false };
            }),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
        });

        await new SessionPauseResumeService(deps).resumeSession('session-1');

        const freshFlagByWorker = Object.fromEntries(
          appendRestoreBoundaryMarker.mock.calls.map((call) => [call[0].id, call[4]]),
        );
        expect(freshFlagByWorker).toEqual({ 'w-converted': true, 'w-ordinary': false });
      });

      it.each([true, false])(
        'gives the marker what the activation reports (%p) for a worker with an ordinary conversation id',
        async (startedNewConversation) => {
          const worker = buildInternalAgentWorker({ id: 'w1', sdkSessionId: 'conversation-1' });
          const persisted = buildPersistedWorktreeSession({ id: 'session-1', serverPid: null, pausedAt: '2026-01-01T00:00:00.000Z' });
          const appendRestoreBoundaryMarker = mock(async (_worker: InternalWorker, _s: string, _r: SessionDataPathResolver, _d: Date, _fresh?: boolean) => {});
          const deps = createMockDeps({
            sessionRepository: {
              ...createMockDeps().sessionRepository,
              findById: mock(async () => persisted),
              update: mock(async () => true),
            },
            appendRestoreBoundaryMarker,
            workerManager: {
              killWorker: mock(async () => {}),
              restoreWorkersFromPersistence: mock(() => new Map<string, InternalWorker>([['w1', worker]])),
              activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation, initialPromptAttached: false })),
              activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
            } satisfies SessionPauseResumeDeps['workerManager'],
          });

          await new SessionPauseResumeService(deps).resumeSession('session-1');

          expect(appendRestoreBoundaryMarker.mock.calls.map((call) => call[4])).toEqual([startedNewConversation]);
          expect(worker.sdkSessionId).toBe('conversation-1');
        },
      );

      it('calls appendRestoreBoundaryMarker before sessionRepository.save', async () => {
        const agentWorker = buildInternalAgentWorker({ id: 'w1' });
        const restoredWorkers = new Map<string, InternalWorker>([['w1', agentWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
        });

        const callOrder: string[] = [];
        const appendRestoreBoundaryMarker = mock(async () => {
          callOrder.push('appendRestoreBoundaryMarker');
        });
        const save = mock(async () => {
          callOrder.push('sessionRepository.save');
        });
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
            save,
          },
          appendRestoreBoundaryMarker,
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(callOrder).toEqual(['appendRestoreBoundaryMarker', 'sessionRepository.save']);
      });
    });

    describe('embedded-agent worker revival (Issue #1264)', () => {
      it('auto-activates a revived embedded-agent worker with an undelivered initial-prompt obligation', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: true,
        });
        const restoredWorkers = new Map([['w-emb', embeddedWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: 'Please summarize the repo',
          initialPromptDelivered: false,
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        const result = await service.resumeSession('session-1');

        expect(result).not.toBeNull();
        expect(activateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb');
      });

      it('refuses the whole resume when the shutdown refuses the auto-activation', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: true,
        });
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: 'Please summarize the repo',
          initialPromptDelivered: false,
        });
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            ...createMockDeps().workerManager,
            restoreWorkersFromPersistence: mock(() => new Map([['w-emb', embeddedWorker]])),
          },
          activateEmbeddedAgentWorker: mock(async () => {
            throw new ServerStoppingError();
          }),
        });
        const service = new SessionPauseResumeService(deps);

        await expect(service.resumeSession('session-1')).rejects.toBeInstanceOf(ServerStoppingError);
        expect(deps.deleteSession).toHaveBeenCalledWith('session-1');
      });

      it('does NOT auto-activate a revived embedded-agent worker whose prompt was already delivered', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: true,
        });
        const restoredWorkers = new Map([['w-emb', embeddedWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: 'Please summarize the repo',
          initialPromptDelivered: true,
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(activateEmbeddedAgentWorker).not.toHaveBeenCalled();
      });

      it('does NOT auto-activate a revived embedded-agent worker that never opted into delivery', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: false,
        });
        const restoredWorkers = new Map([['w-emb', embeddedWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: 'Please summarize the repo',
          initialPromptDelivered: false,
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(activateEmbeddedAgentWorker).not.toHaveBeenCalled();
      });

      it('does NOT auto-activate when session.initialPrompt is undefined', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: true,
        });
        const restoredWorkers = new Map([['w-emb', embeddedWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPromptDelivered: false,
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(activateEmbeddedAgentWorker).not.toHaveBeenCalled();
      });

      it('does NOT auto-activate when session.initialPrompt is whitespace-only', async () => {
        const embeddedWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb',
          deliverInitialPromptOnActivation: true,
        });
        const restoredWorkers = new Map([['w-emb', embeddedWorker]]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: '   \n\t  ',
          initialPromptDelivered: false,
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(activateEmbeddedAgentWorker).not.toHaveBeenCalled();
      });

      it('logs and isolates a failure in one eligible worker\'s activation without aborting resume or affecting a second eligible worker', async () => {
        const failingWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb-fail',
          deliverInitialPromptOnActivation: true,
        });
        const okWorker = buildInternalEmbeddedAgentWorker({
          id: 'w-emb-ok',
          deliverInitialPromptOnActivation: true,
        });
        const restoredWorkers = new Map([
          ['w-emb-fail', failingWorker],
          ['w-emb-ok', okWorker],
        ]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          initialPrompt: 'Please summarize the repo',
          initialPromptDelivered: false,
        });

        const activateEmbeddedAgentWorker = mock(async (_sessionId: string, workerId: string) => {
          if (workerId === 'w-emb-fail') {
            throw new Error('activation exploded');
          }
        });
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        // Must not reject/throw — the outer resume flow completes normally.
        const result = await service.resumeSession('session-1');

        expect(result).not.toBeNull();
        // Both workers were attempted...
        expect(activateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb-fail');
        // ...and the second worker's revival was not skipped/aborted by the first's throw.
        expect(activateEmbeddedAgentWorker).toHaveBeenCalledWith('session-1', 'w-emb-ok');
        expect(activateEmbeddedAgentWorker).toHaveBeenCalledTimes(2);
        // No rollback: the session was not removed/killed as a result of this failure.
        expect(deps.deleteSession).not.toHaveBeenCalled();
        expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
      });

      it('never calls activateEmbeddedAgentWorker for a session with no embedded-agent workers, and PTY activation is unaffected', async () => {
        const agentWorker = buildInternalAgentWorker({ id: 'w1' });
        const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
        const restoredWorkers = new Map<string, InternalWorker>([
          ['w1', agentWorker],
          ['w2', terminalWorker],
        ]);
        const persisted = buildPersistedWorktreeSession({
          id: 'session-1',
          serverPid: null,
          pausedAt: '2026-01-01T00:00:00.000Z',
          workers: [
            buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' }),
            buildPersistedTerminalWorker({ id: 'w2' }),
          ],
        });

        const activateEmbeddedAgentWorker = mock(async () => {});
        const activateAgentWorkerPty = mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false }));
        const activateTerminalWorkerPty = mock(async () => ({ spawned: true }));
        const deps = createMockDeps({
          sessionRepository: {
            ...createMockDeps().sessionRepository,
            findById: mock(async () => persisted),
            update: mock(async () => true),
          },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => restoredWorkers),
            activateAgentWorkerPty,
            activateTerminalWorkerPty,
          } satisfies SessionPauseResumeDeps['workerManager'],
          activateEmbeddedAgentWorker,
        });
        const service = new SessionPauseResumeService(deps);

        await service.resumeSession('session-1');

        expect(activateEmbeddedAgentWorker).not.toHaveBeenCalled();
        expect(activateAgentWorkerPty).toHaveBeenCalledTimes(1);
        expect(activateTerminalWorkerPty).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("the lock held for a conversion 'prepare'", () => {
    it('excludes a conversion and a deletion until released', () => {
      const service = new SessionPauseResumeService(createMockDeps());

      expect(service.acquireLifecycleLock('session-1', 'prepare')).toBe(true);
      expect(service.peekLifecycleLockHolder('session-1')).toBe('prepare');
      expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(false);
      expect(service.acquireDeletionLock('session-1')).toBe(false);
      service.releaseLifecycleLock('session-1');
      expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(true);
    });
  });

  describe('the lock held for a parameter write (Issue #2410)', () => {
    it('excludes a conversion, a deletion and a resume of a paused session until released', async () => {
      const persisted = buildPersistedWorktreeSession({
        id: 'session-1',
        serverPid: null,
        pausedAt: '2026-01-01T00:00:00.000Z',
        workers: [buildPersistedAgentWorker({ id: 'w1', agentId: 'test-agent' })],
      });
      const findById = mock(async () => persisted);
      const activateAgentWorkerPty = mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false }));
      const service = new SessionPauseResumeService(
        createMockDeps({
          sessionRepository: { ...createMockDeps().sessionRepository, findById, update: mock(async () => true) },
          workerManager: {
            killWorker: mock(async () => {}),
            restoreWorkersFromPersistence: mock(() => new Map([['w1', buildInternalAgentWorker({ id: 'w1' })]])),
            activateAgentWorkerPty,
            activateTerminalWorkerPty: mock(async () => ({ spawned: true })),
          } satisfies SessionPauseResumeDeps['workerManager'],
        }),
      );

      expect(service.acquireLifecycleLock('session-1', 'parameters')).toBe(true);
      expect(service.acquireLifecycleLock('session-1', 'conversion')).toBe(false);
      expect(service.acquireDeletionLock('session-1')).toBe(false);
      await expect(service.resumeSession('session-1')).rejects.toMatchObject({ code: 'session_busy' });
      expect(findById).not.toHaveBeenCalled();
      expect(activateAgentWorkerPty).not.toHaveBeenCalled();
      expect(service.peekLifecycleLockHolder('session-1')).toBe('parameters');

      service.releaseLifecycleLock('session-1');
      expect(await service.resumeSession('session-1')).not.toBeNull();
      expect(activateAgentWorkerPty).toHaveBeenCalledTimes(1);
    });
  });
});

describe('who paused a session', () => {
  const EARLIER = '2024-01-01T01:00:00.000Z';
  const LATER = '2024-02-02T00:00:00.000Z';

  function pausedRow(over: Partial<PersistedSession> = {}): PersistedSession {
    return { ...buildPersistedWorktreeSession({ id: 'session-1', serverPid: null, workers: [] }), ...over } as PersistedSession;
  }

  /** A service over one stored row that `save` and `update` change. */
  function setup(initial: PersistedSession | null, over: Partial<SessionPauseResumeDeps> = {}) {
    const updates: SessionUpdateFields[] = [];
    const restores: Parameters<SessionRepository['restorePause']>[] = [];
    const base = createMockDeps(over);
    const deps: SessionPauseResumeDeps = {
      ...base,
      sessionRepository: {
        ...base.sessionRepository,
        findById: mock(async () => initial),
        update: mock(async (_id: string, fields: SessionUpdateFields) => {
          updates.push(fields);
          return true;
        }),
        restorePause: mock(async (...args: Parameters<SessionRepository['restorePause']>) => {
          restores.push(args);
          return true;
        }),
      },
    };
    return {
      service: new SessionPauseResumeService(deps),
      deps,
      updates,
      restores,
    };
  }

  const failingActivation: SessionPauseResumeDeps['workerManager'] = {
    killWorker: mock(async () => {}),
    restoreWorkersFromPersistence: mock(() => new Map([['w1', buildInternalTerminalWorker({ id: 'w1' })]])),
    activateAgentWorkerPty: mock(async () => ({ spawned: true, startedNewConversation: false, initialPromptAttached: false })),
    activateTerminalWorkerPty: mock(async () => { throw new Error('cannot start'); }),
  };

  for (const origin of ['user', 'agent', 'server'] as const) {
    it(`pauseSession stores the origin ${origin} with the pause time`, async () => {
      const session = buildInternalWorktreeSession();
      const deps = createMockDeps({ getSession: () => session });

      await new SessionPauseResumeService(deps).pauseSession(session.id, origin);

      const [saved] = (deps.sessionRepository.save as ReturnType<typeof mock>).mock.calls[0] as [PersistedSession];
      expect(saved.pausedAt).toBeDefined();
      expect(saved.pausedOrigin).toBe(origin);
    });
  }

  for (const origin of ['user', 'agent', 'server', undefined] as const) {
    it(`a resume that fails keeps the pause it found (origin ${origin ?? 'unknown'})`, async () => {
      const { service, restores } = setup(pausedRow({ pausedAt: EARLIER, pausedOrigin: origin }), {
        workerManager: failingActivation,
      });

      await expect(service.resumeSession('session-1')).rejects.toThrow();

      expect(restores).toEqual([['session-1', EARLIER, { pausedAt: EARLIER, origin: origin ?? null }]]);
    });
  }

  it('a resume that fails on a row that was not paused stores the pause as the server\'s', async () => {
    const { service, restores } = setup(pausedRow(), { workerManager: failingActivation });

    await expect(service.resumeSession('session-1', false)).rejects.toThrow();

    expect(restores).toEqual([['session-1', null, { pausedAt: expect.any(String), origin: 'server' }]]);
  });

  /** A server-paused session in a real SQLite repository, and a person's pause to land on it. */
  async function overSqlite(
    run: (repository: SqliteSessionRepository, personPauses: () => Promise<unknown>) => Promise<void>,
  ) {
    const db = await initializeDatabase(':memory:');
    try {
      const repository = new SqliteSessionRepository(db);
      await repository.save(
        buildPersistedQuickSession({ id: 'session-1', serverPid: undefined, pausedAt: EARLIER, pausedOrigin: 'server' }),
      );
      // Bound before any test spies on it.
      const write = repository.update.bind(repository);
      await run(repository, () => write('session-1', { pause: { pausedAt: LATER, origin: 'user' } }));
      const row = await repository.findById('session-1');
      expect(row).toMatchObject({ pausedAt: LATER, pausedOrigin: 'user' });
      expect(row?.serverPid).toBeUndefined();
    } finally {
      await db.destroy();
    }
  }

  it('a resume that fails does not overwrite a pause made while it was failing', async () => {
    await overSqlite(async (repository, personPauses) => {
      const deps = {
        ...createMockDeps({
          workerManager: failingActivation,
          getRepositoryEnvVars: mock(async () => {
            await personPauses();
            return {};
          }),
        }),
        sessionRepository: repository,
      };

      await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toThrow();
    });
  });

  it('a pause that lands just before the rollback writes is not overwritten', async () => {
    await overSqlite(async (repository, personPauses) => {
      // The person's pause is written after everything the rollback read, as its write starts,
      // whichever of the two writing methods it uses.
      const update = repository.update.bind(repository);
      spyOn(repository, 'update').mockImplementation(async (...args) => {
        await personPauses();
        return update(...args);
      });
      const restorePause = repository.restorePause.bind(repository);
      spyOn(repository, 'restorePause').mockImplementation(async (...args) => {
        await personPauses();
        return restorePause(...args);
      });
      const deps = { ...createMockDeps({ workerManager: failingActivation }), sessionRepository: repository };

      await expect(new SessionPauseResumeService(deps).resumeSession('session-1')).rejects.toThrow();
    });
  });

  it('the server resume resumes a session the server paused', async () => {
    const { service, deps } = setup(pausedRow({ pausedAt: EARLIER, pausedOrigin: 'server' }));

    expect(await service.resumeSessionPausedByServer('session-1')).not.toBeNull();
    expect(deps.sessionRepository.save).toHaveBeenCalledTimes(1);
  });

  for (const [name, row] of [
    ['a person', { pausedAt: EARLIER, pausedOrigin: 'user' }],
    ['an agent', { pausedAt: EARLIER, pausedOrigin: 'agent' }],
    ['nobody known', { pausedAt: EARLIER }],
    ['no one, not being paused', {}],
  ] as const) {
    it(`the server resume leaves a session paused by ${name}`, async () => {
      const { service, deps } = setup(pausedRow(row));

      expect(await service.resumeSessionPausedByServer('session-1')).toBeNull();
      expect(deps.sessionRepository.save).not.toHaveBeenCalled();
      expect(deps.setSession).not.toHaveBeenCalled();
    });
  }

  it('the server resume runs no resume command, which a person\'s resume of the same row runs', async () => {
    const row = pausedRow({ pausedAt: EARLIER, pausedOrigin: 'server' });
    const byServer = setup(row, { hasSessionHookCommand: mock(() => true) });
    const byPerson = setup(row, { hasSessionHookCommand: mock(() => true) });

    expect(await byServer.service.resumeSessionPausedByServer('session-1')).not.toBeNull();
    expect(await byPerson.service.resumeSession('session-1')).not.toBeNull();

    expect(byServer.deps.runSessionHookCommand).not.toHaveBeenCalled();
    expect(byPerson.deps.runSessionHookCommand).toHaveBeenCalledTimes(1);
  });

  it('the server resume does nothing while another operation holds the session', async () => {
    const { service, deps } = setup(pausedRow({ pausedAt: EARLIER, pausedOrigin: 'server' }));
    service.acquireLifecycleLock('session-1', 'conversion');

    expect(await service.resumeSessionPausedByServer('session-1')).toBeNull();
    expect(deps.sessionRepository.findById).not.toHaveBeenCalled();
  });

  it('marks a row with no pause time and no owner as paused by the server, and releases the lock', async () => {
    const { service, updates } = setup(pausedRow());

    expect(await service.markPausedByServer('session-1')).toBe(true);
    expect(updates).toEqual([{ pause: { pausedAt: expect.any(String), origin: 'server' } }]);
    expect(service.peekLifecycleLockHolder('session-1')).toBeUndefined();
  });

  for (const [name, row] of [
    ['already paused', pausedRow({ pausedAt: EARLIER, pausedOrigin: 'user' })],
    ['owned by a server', pausedRow({ serverPid: 4242 })],
    ['orphaned', pausedRow({ recoveryState: 'orphaned' })],
    ['gone', null],
  ] as const) {
    it(`does not mark a row that is ${name}`, async () => {
      const { service, updates } = setup(row);

      expect(await service.markPausedByServer('session-1')).toBe(false);
      expect(updates).toEqual([]);
    });
  }

  it('does not mark while a conversion holds the session, and does after', async () => {
    const { service, updates } = setup(pausedRow());
    service.acquireLifecycleLock('session-1', 'conversion');

    expect(await service.markPausedByServer('session-1')).toBe(false);
    expect(updates).toEqual([]);

    service.releaseLifecycleLock('session-1');
    expect(await service.markPausedByServer('session-1')).toBe(true);
  });

  it('does not mark a session that is in memory', async () => {
    const { service, updates } = setup(pausedRow(), { getSession: () => buildInternalWorktreeSession() });

    expect(await service.markPausedByServer('session-1')).toBe(false);
    expect(updates).toEqual([]);
  });
});
