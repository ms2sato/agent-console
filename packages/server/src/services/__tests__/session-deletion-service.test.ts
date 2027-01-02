import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import type { Kysely } from 'kysely';
import { SessionDeletionService, type SessionDeletionDeps } from '../session-deletion-service.js';
import type { InternalSession } from '../internal-types.js';
import { SessionSaveGate } from '../session-save-gate.js';
import { SessionDataPathResolver } from '../../lib/session-data-path-resolver.js';
import type { WorkerManager } from '../worker-manager.js';
import { JobQueue as RealJobQueue, JOB_TYPES, type JobQueue } from '../../jobs/index.js';
import type { Database } from '../../database/schema.js';
import { createDatabaseForTest } from '../../database/connection.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SqliteTodoRepository } from '../../repositories/sqlite-todo-repository.js';
import type { CreateTodoParams } from '../../repositories/todo-repository.js';
import { sessionAttentionTodoId } from '@agent-console/shared';
import { rootLogger } from '../../lib/logger.js';
import type { NotificationManager } from '../notifications/notification-manager.js';
import type { MessageService } from '../message-service.js';
import { InterSessionMessageService } from '../inter-session-message-service.js';
import { TimerManager } from '../timer-manager.js';
import { ConditionalWakeupManager } from '../conditional-wakeup-manager.js';
import { InteractiveProcessManager } from '../interactive-process-manager.js';
import { SqliteTimerRepository } from '../../repositories/sqlite-timer-repository.js';
import { DataIntegrityError } from '../../database/mappers.js';
import type { MemoService } from '../memo-service.js';
import type { sweepOrphanProcesses } from '../orphan-process-sweeper.js';
import {
  buildInternalAgentWorker,
  buildInternalTerminalWorker,
  buildInternalGitDiffWorker,
  buildInternalFileViewerWorker,
  buildInternalEmbeddedAgentWorker,
  buildInternalWorktreeSession,
  buildPersistedWorktreeSession,
} from '../../__tests__/utils/build-test-data.js';


type SweepFn = typeof sweepOrphanProcesses;

// Default sweep stub: keeps every test off the real `/proc` scan.
function createSweepStub(killedCount = 0): ReturnType<typeof mock<SweepFn>> {
  return mock<SweepFn>(async () => ({
    killedCount,
    raw: { stdout: `SWEPT=${killedCount}\n`, stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
  }));
}

// WorkerManager / JobQueue / NotificationManager / MessageService /
// InterSessionMessageService / MemoService are concrete classes with
// private fields, so a plain object implementing only the methods a test
// actually exercises cannot satisfy the class type structurally. Each
// helper types its parameter as `Partial<X>`, so every provided method
// name and signature is checked against the real class (a stale or
// misspelled method name is a compile error), and performs exactly one
// assertion inside the helper body to bridge the private-member gap --
// instead of a two-step `unknown`-then-X bypass at every call site, which
// skips both checks.
function asWorkerManager(stub: Partial<WorkerManager>): WorkerManager {
  return stub as WorkerManager;
}

function asJobQueue(stub: Partial<JobQueue>): JobQueue {
  return stub as JobQueue;
}

function asNotificationManager(stub: Partial<NotificationManager>): NotificationManager {
  return stub as NotificationManager;
}

function asMessageService(stub: Partial<MessageService>): MessageService {
  return stub as MessageService;
}

function asInterSessionMessageService(
  stub: Partial<InterSessionMessageService>,
): InterSessionMessageService {
  return stub as InterSessionMessageService;
}

function asMemoService(stub: Partial<MemoService>): MemoService {
  return stub as MemoService;
}

function createMockDeps(overrides?: Partial<SessionDeletionDeps>): SessionDeletionDeps {
  const sessions = new Map<string, InternalSession>();
  return {
    getSession: (id) => sessions.get(id),
    setSession: (id, session) => sessions.set(id, session),
    deleteSessionFromMemory: (id) => sessions.delete(id),
    saveGate: new SessionSaveGate(),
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
    workerManager: asWorkerManager({
      killWorker: mock(async () => {}),
    }),
    jobQueue: asJobQueue({
      enqueue: mock(async () => 'job-id'),
    }),
    notificationManager: asNotificationManager({
      cleanupSession: mock(() => {}),
    }),
    messageService: asMessageService({
      clearSession: mock(() => {}),
    }),
    interSessionMessageService: asInterSessionMessageService({
      deleteSessionMessages: mock(async () => {}),
    }),
    memoService: asMemoService({
      deleteMemo: mock(async () => {}),
    }),
    getPathResolverForSession: () => new SessionDataPathResolver('/test/config/repositories/test-repo', '/test/config'),
    getPathResolverForPersistedSession: () => new SessionDataPathResolver('/test/config/repositories/test-repo', '/test/config'),
    getSessionScope: () => ({ scope: 'repository', slug: 'test-repo' }),
    getPersistedSessionScope: () => ({ scope: 'repository', slug: 'test-repo' }),
    getSessionLifecycleCallbacks: () => undefined,
    getWebSocketCallbacks: () => null,
    getTimerCleanupCallback: () => undefined,
    getPersistedTimerCleanupCallback: () => undefined,
    getConditionalWakeupCleanupCallback: () => undefined,
    getProcessCleanupCallback: () => undefined,
    stopBranchWatching: () => {},
    deactivateEmbeddedAgentWorker: mock(async () => {}),
    discardHeldEmbeddedNotifications: mock(() => {}),
    resolveSpawnUsername: async () => 'target-user',
    sweepOrphanProcessesImpl: createSweepStub(),
    ...overrides,
  };
}

describe('SessionDeletionService', () => {
  beforeEach(() => {
  });

  describe('killSessionWorkers', () => {
    it('should do nothing if session is not found', async () => {
      const deps = createMockDeps();
      const service = new SessionDeletionService(deps);

      await service.killSessionWorkers('non-existent');

      expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
    });

    it('should kill PTY workers but not git-diff workers, and leave the diff watch alone (a recoverable kill)', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const terminalWorker = buildInternalTerminalWorker({ id: 'w2' });
      const gitDiffWorker = buildInternalGitDiffWorker({ id: 'w3' });

      const session = buildInternalWorktreeSession(
        [agentWorker, terminalWorker, gitDiffWorker],
      );

      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });
      const service = new SessionDeletionService(deps);

      await service.killSessionWorkers('session-1');

      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(2);
      // killSessionWorkers runs before a worktree removal that can fail and keep the session: no teardown here.
      expect(stopWorkerWatching).not.toHaveBeenCalled();
    });

    it('a recoverable kill (killSessionWorkers) leaves a file-viewer worker\'s watch alone: zero stopWorkerWatching calls, nothing killed, no deactivation', async () => {
      const agentWorker = buildInternalAgentWorker({ id: 'w1' });
      const viewer = buildInternalFileViewerWorker({ id: 'w-fv' });
      const session = buildInternalWorktreeSession([agentWorker, viewer]);
      const deactivateEmbeddedAgentWorker = mock(async () => {});
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        deactivateEmbeddedAgentWorker,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });
      const service = new SessionDeletionService(deps);

      await service.killSessionWorkers(session.id);

      // killSessionWorkers also runs when a worktree removal fails recoverably and the session is kept for a retry.
      expect(stopWorkerWatching).not.toHaveBeenCalled();

      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      expect(deps.workerManager.killWorker).toHaveBeenCalledWith(agentWorker, session.id);
      expect(deactivateEmbeddedAgentWorker).not.toHaveBeenCalled();
    });

    it('should deactivate embedded-agent workers instead of killWorker (polarity guard)', async () => {
      const embeddedWorker = buildInternalEmbeddedAgentWorker({ id: 'w-emb' });
      const session = buildInternalWorktreeSession([embeddedWorker]);

      const deactivateEmbeddedAgentWorker = mock(async () => {});
      const deps = createMockDeps({
        getSession: () => session,
        deactivateEmbeddedAgentWorker,
      });
      const service = new SessionDeletionService(deps);

      await service.killSessionWorkers(session.id);

      // killWorker no-ops on embedded-agent workers (not PTY-backed), so the
      // subprocess would leak without this branch.
      expect(deactivateEmbeddedAgentWorker).toHaveBeenCalledWith(session.id, 'w-emb');
      expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
    });
  });

  describe('deleteSession', () => {
    describe('orphan-process sweep', () => {
      it('sweeps once with the session id and resolved username, after the worker kills', async () => {
        const order: string[] = [];
        const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
        const sweep = mock<SweepFn>(async (sessionId, username) => {
          order.push(`sweep:${sessionId}:${username}`);
          return { killedCount: 0, raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false } };
        });
        const deps = createMockDeps({
          getSession: (id) => (id === 'session-1' ? session : undefined),
          workerManager: asWorkerManager({
            killWorker: mock(async () => {
              order.push('kill');
            }),
          }),
          resolveSpawnUsername: async (createdBy) => `resolved-for-${createdBy}`,
          sweepOrphanProcessesImpl: sweep,
        });

        const result = await new SessionDeletionService(deps).deleteSession('session-1');

        expect(result).toBe(true);
        expect(sweep).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['kill', `sweep:session-1:resolved-for-${session.createdBy}`]);
      });

      it('does not fail the delete when the sweep rejects', async () => {
        const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
        const deps = createMockDeps({
          getSession: (id) => (id === 'session-1' ? session : undefined),
          sweepOrphanProcessesImpl: mock<SweepFn>(async () => {
            throw new Error('sweep exploded');
          }),
        });

        expect(await new SessionDeletionService(deps).deleteSession('session-1')).toBe(true);
      });

      it('does not fail the delete when the sweep reports a non-success result', async () => {
        const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
        const deps = createMockDeps({
          getSession: (id) => (id === 'session-1' ? session : undefined),
          sweepOrphanProcessesImpl: mock<SweepFn>(async () => ({
            killedCount: 0,
            raw: { stdout: '', stderr: 'boom', exitCode: 1, timedOut: true, cwdFailed: false },
          })),
        });

        expect(await new SessionDeletionService(deps).deleteSession('session-1')).toBe(true);
      });

      it('does not fail the delete when resolving the spawn username throws', async () => {
        const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
        const sweep = createSweepStub();
        const deps = createMockDeps({
          getSession: (id) => (id === 'session-1' ? session : undefined),
          resolveSpawnUsername: async () => {
            throw new Error('no such user');
          },
          sweepOrphanProcessesImpl: sweep,
        });

        expect(await new SessionDeletionService(deps).deleteSession('session-1')).toBe(true);
        expect(sweep).not.toHaveBeenCalled();
      });
    });

    it('should return false if session is not found', async () => {
      const deps = createMockDeps();
      const service = new SessionDeletionService(deps);

      const result = await service.deleteSession('non-existent');

      expect(result).toBe(false);
    });

    it('should delete session and clean up all resources', async () => {
      const session = buildInternalWorktreeSession(
        [buildInternalAgentWorker({ id: 'w1' })],
      );

      const onSessionDeleted = mock(() => {});
      const notifySessionDeleted = mock(() => {});
      const enqueueMock = mock<JobQueue['enqueue']>(async () => 'job-id');

      const deps = createMockDeps({
        getSession: (id) => id === 'session-1' ? session : undefined,
        getSessionLifecycleCallbacks: () => ({ onSessionDeleted }),
        getWebSocketCallbacks: () => ({ notifySessionDeleted, stopWorkerWatching: mock(() => {}) }),
        jobQueue: asJobQueue({ enqueue: enqueueMock }),
      });
      const service = new SessionDeletionService(deps);

      const result = await service.deleteSession('session-1');

      // Cleanup job payload uses {scope, slug} — not the legacy `repositoryName`.
      const enqueueCall = enqueueMock.mock.calls[0];
      expect(enqueueCall[1]).toEqual({
        sessionId: 'session-1',
        scope: 'repository',
        slug: 'test-repo',
      });

      expect(result).toBe(true);
      // WebSocket notification happens before killing
      expect(notifySessionDeleted).toHaveBeenCalledWith('session-1');
      // Worker killed
      expect(deps.workerManager.killWorker).toHaveBeenCalledTimes(1);
      // Cleanup job enqueued
      expect(deps.jobQueue!.enqueue).toHaveBeenCalledTimes(1);
      // Notification cleanup
      expect(deps.notificationManager!.cleanupSession).toHaveBeenCalledWith('session-1');
      // Message cleanup
      expect(deps.messageService.clearSession).toHaveBeenCalledWith('session-1');
      // Inter-session message cleanup
      expect(deps.interSessionMessageService.deleteSessionMessages).toHaveBeenCalledTimes(1);
      // Memo cleanup
      expect(deps.memoService.deleteMemo).toHaveBeenCalledTimes(1);
      // Persistence deletion
      expect(deps.sessionRepository.delete).toHaveBeenCalledWith('session-1');
      // Lifecycle callback
      expect(onSessionDeleted).toHaveBeenCalledWith('session-1');
    });

    it('should throw if jobQueue is not available', async () => {
      const session = buildInternalWorktreeSession();

      const deps = createMockDeps({
        getSession: () => session,
        jobQueue: null,
      });
      const service = new SessionDeletionService(deps);

      await expect(service.deleteSession('session-1')).rejects.toThrow(
        'JobQueue not available'
      );
    });

    it('should restore in-memory session if persistence delete fails', async () => {
      const session = buildInternalWorktreeSession(
        [buildInternalAgentWorker({ id: 'w1' })],
      );

      const setSession = mock(() => {});

      const deps = createMockDeps({
        getSession: (id) => id === 'session-1' ? session : undefined,
        setSession,
        sessionRepository: {
          findAll: mock(async () => []),
          findById: mock(async () => null),
          findByServerPid: mock(async () => []),
          save: mock(async () => {}),
          saveAll: mock(async () => {}),
          update: mock(async () => true),
          delete: mock(async () => { throw new Error('Persistence failure'); }),
          findPaused: mock(async () => []),
          findAllSessionRefs: mock(async () => []),
          restorePause: mock(async () => true),
          setPauseOrigin: mock(async () => true),
          findSessionRefsByRepositoryId: mock(async () => []),
        },
      });
      const service = new SessionDeletionService(deps);

      await expect(service.deleteSession('session-1')).rejects.toThrow('Persistence failure');
      expect(setSession).toHaveBeenCalledWith('session-1', session);
    });

    it('should call timer cleanup callback if set', async () => {
      const session = buildInternalWorktreeSession();
      const timerCleanup = mock(() => {});

      const deps = createMockDeps({
        getSession: () => session,
        getTimerCleanupCallback: () => timerCleanup,
      });
      const service = new SessionDeletionService(deps);

      await service.deleteSession('session-1');

      expect(timerCleanup).toHaveBeenCalledWith('session-1');
    });

    it('should call conditional wakeup cleanup callback if set', async () => {
      const session = buildInternalWorktreeSession();
      const conditionalWakeupCleanup = mock(async () => {});

      const deps = createMockDeps({
        getSession: () => session,
        getConditionalWakeupCleanupCallback: () => conditionalWakeupCleanup,
      });
      const service = new SessionDeletionService(deps);

      await service.deleteSession('session-1');

      expect(conditionalWakeupCleanup).toHaveBeenCalledWith('session-1');
    });

    it('should stop the watch subscription of a file-viewer worker during deletion, and kill or deactivate nothing', async () => {
      const session = buildInternalWorktreeSession([buildInternalFileViewerWorker({ id: 'w-fv' })]);
      const deactivateEmbeddedAgentWorker = mock(async () => {});
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        deactivateEmbeddedAgentWorker,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });
      const service = new SessionDeletionService(deps);

      expect(await service.deleteSession('session-1')).toBe(true);

      // Once at the start (sockets already open) and once right before the memory removal (a socket that finished opening meanwhile).
      expect(stopWorkerWatching).toHaveBeenCalledTimes(2);
      expect(stopWorkerWatching).toHaveBeenCalledWith('session-1', 'w-fv');

      expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
      expect(deactivateEmbeddedAgentWorker).not.toHaveBeenCalled();
    });

    // A socket accepted before the deletion can finish opening during the awaited cleanup, while the session
    // still exists. Polarity: without the second teardown right before the memory removal, the watch it starts
    // is never released (after removal its socket's cleanup cannot find the worker).
    it('repeats the worker-wide watch teardown right before the session leaves memory (git-diff and file-viewer)', async () => {
      const session = buildInternalWorktreeSession([
        buildInternalGitDiffWorker({ id: 'w-diff' }),
        buildInternalFileViewerWorker({ id: 'w-fv' }),
      ]);
      const events: string[] = [];
      const stopWorkerWatching = mock((_sessionId: string, workerId: string) => {
        events.push(`stop:${workerId}`);
      });
      const deleteSessionFromMemory = mock((_id: string) => {
        events.push('memory-removed');
      });
      const deps = createMockDeps({
        getSession: () => session,
        deleteSessionFromMemory,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });

      await new SessionDeletionService(deps).deleteSession('session-1');

      expect(events).toEqual(['stop:w-diff', 'stop:w-fv', 'stop:w-diff', 'stop:w-fv', 'memory-removed']);
    });

    // The open-time refusal marker lives in SessionManager, so the service's sequence must not have changed:
    // notify first, then the teardown/kill loop (workers in map order), then the second watch teardown, then memory removal.
    it('keeps the deletion sequence: notify, kill, second watch teardown, memory removal (no extra notify)', async () => {
      const session = buildInternalWorktreeSession([
        buildInternalAgentWorker({ id: 'w-agent' }),
        buildInternalGitDiffWorker({ id: 'w-diff' }),
      ]);
      const events: string[] = [];
      const notifySessionDeleted = mock((id: string) => {
        events.push(`notify:${id}`);
      });
      const stopWorkerWatching = mock((_sessionId: string, workerId: string) => {
        events.push(`stop:${workerId}`);
      });
      const deps = createMockDeps({
        getSession: () => session,
        deleteSessionFromMemory: (id) => {
          events.push(`memory-removed:${id}`);
          return true;
        },
        workerManager: asWorkerManager({
          killWorker: mock(async (worker: { id: string }) => {
            events.push(`kill:${worker.id}`);
          }),
        }),
        getWebSocketCallbacks: () => ({ notifySessionDeleted, stopWorkerWatching }),
      });

      await new SessionDeletionService(deps).deleteSession('session-1');

      expect(events).toEqual([
        'notify:session-1',
        'kill:w-agent',
        'stop:w-diff',
        'stop:w-diff',
        'memory-removed:session-1',
      ]);
      expect(notifySessionDeleted).toHaveBeenCalledTimes(1);
    });

    it('should stop no worker watch when the session has no git-diff or file-viewer worker (the empty case)', async () => {
      const session = buildInternalWorktreeSession([buildInternalAgentWorker({ id: 'w1' })]);
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});
      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });

      await new SessionDeletionService(deps).deleteSession('session-1');

      expect(stopWorkerWatching).not.toHaveBeenCalled();
    });

    it('should stop the watch of each git-diff worker during the final deletion, by worker (never by path)', async () => {
      const session = buildInternalWorktreeSession(
        [buildInternalGitDiffWorker({ id: 'w1' })],
      );
      const stopWorkerWatching = mock((_sessionId: string, _workerId: string) => {});

      const deps = createMockDeps({
        getSession: () => session,
        getWebSocketCallbacks: () => ({ notifySessionDeleted: mock(() => {}), stopWorkerWatching }),
      });
      const service = new SessionDeletionService(deps);

      await service.deleteSession('session-1');

      // Once at the start and once right before the memory removal (see the dedicated repeat-teardown test).
      expect(stopWorkerWatching).toHaveBeenCalledTimes(2);
      expect(stopWorkerWatching).toHaveBeenCalledWith('session-1', 'w1');
      expect(deps.workerManager.killWorker).not.toHaveBeenCalled();
    });

    it('should not fail if inter-session message cleanup throws', async () => {
      const session = buildInternalWorktreeSession();

      const deps = createMockDeps({
        getSession: () => session,
        interSessionMessageService: asInterSessionMessageService({
          deleteSessionMessages: mock(async () => { throw new Error('cleanup error'); }),
        }),
      });
      const service = new SessionDeletionService(deps);

      const result = await service.deleteSession('session-1');
      expect(result).toBe(true);
    });

    it('should not fail if memo cleanup throws', async () => {
      const session = buildInternalWorktreeSession();

      const deps = createMockDeps({
        getSession: () => session,
        memoService: asMemoService({
          deleteMemo: mock(async () => { throw new Error('memo error'); }),
        }),
      });
      const service = new SessionDeletionService(deps);

      const result = await service.deleteSession('session-1');
      expect(result).toBe(true);
    });

    it('should skip enqueueing cleanup job when getSessionScope returns null (orphaned)', async () => {
      // Simulate an orphaned session whose (scope, slug) cannot be resolved.
      // The service must still delete the DB row and complete successfully,
      // but must NOT enqueue a cleanup job that would fall back to _quick/.
      const session = buildInternalWorktreeSession(
        [buildInternalAgentWorker({ id: 'w1' })],
      );

      const deps = createMockDeps({
        getSession: (id) => id === 'session-1' ? session : undefined,
        getSessionScope: () => null, // orphaned — no scope available
      });
      const service = new SessionDeletionService(deps);

      const result = await service.deleteSession('session-1');

      expect(result).toBe(true);
      // No cleanup job enqueued — we never want to risk cross-scope deletion.
      expect(deps.jobQueue!.enqueue).not.toHaveBeenCalled();
      // Persistence row must still be removed so the orphan does not leak.
      expect(deps.sessionRepository.delete).toHaveBeenCalledWith('session-1');
    });
  });

  describe('forceDeleteSession', () => {
    it('should delegate to deleteSession for in-memory sessions', async () => {
      const session = buildInternalWorktreeSession();

      const deps = createMockDeps({
        getSession: (id) => id === 'session-1' ? session : undefined,
      });
      const service = new SessionDeletionService(deps);

      const result = await service.forceDeleteSession('session-1');

      expect(result).toBe(true);
      expect(deps.sessionRepository.delete).toHaveBeenCalledWith('session-1');
    });

    it('should delete from persistence for orphaned sessions', async () => {
      const persisted = buildPersistedWorktreeSession({ id: 'orphan-1' });
      const onSessionDeleted = mock(() => {});

      const deps = createMockDeps({
        sessionRepository: {
          findAll: mock(async () => []),
          findById: mock(async (id: string) => id === 'orphan-1' ? persisted : null),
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
        getSessionLifecycleCallbacks: () => ({ onSessionDeleted }),
      });
      const service = new SessionDeletionService(deps);

      const result = await service.forceDeleteSession('orphan-1');

      expect(result).toBe(true);
      expect(deps.sessionRepository.delete).toHaveBeenCalledWith('orphan-1');
      expect(deps.jobQueue!.enqueue).toHaveBeenCalledTimes(1);
      expect(deps.memoService.deleteMemo).toHaveBeenCalledTimes(1);
      expect(onSessionDeleted).toHaveBeenCalledWith('orphan-1');
    });

    it('should return false if session not found anywhere', async () => {
      const deps = createMockDeps();
      const service = new SessionDeletionService(deps);

      const result = await service.forceDeleteSession('non-existent');

      expect(result).toBe(false);
    });

    it('should handle orphaned session without jobQueue', async () => {
      const persisted = buildPersistedWorktreeSession({ id: 'orphan-1' });

      const deps = createMockDeps({
        jobQueue: null,
        sessionRepository: {
          findAll: mock(async () => []),
          findById: mock(async (id: string) => id === 'orphan-1' ? persisted : null),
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
      });
      const service = new SessionDeletionService(deps);

      const result = await service.forceDeleteSession('orphan-1');

      expect(result).toBe(true);
      expect(deps.sessionRepository.delete).toHaveBeenCalledWith('orphan-1');
    });

    it('should not fail if memo cleanup throws for orphaned session', async () => {
      const persisted = buildPersistedWorktreeSession({ id: 'orphan-1' });

      const deps = createMockDeps({
        sessionRepository: {
          findAll: mock(async () => []),
          findById: mock(async (id: string) => id === 'orphan-1' ? persisted : null),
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
        memoService: asMemoService({
          deleteMemo: mock(async () => { throw new Error('memo error'); }),
        }),
      });
      const service = new SessionDeletionService(deps);

      const result = await service.forceDeleteSession('orphan-1');
      expect(result).toBe(true);
    });
  });
});

describe('SessionDeletionService delete transaction (real DB, real JobQueue)', () => {
  let db: Kysely<Database>;
  let sessionRepository: SqliteSessionRepository;
  let jobQueue: RealJobQueue;
  let memory: Map<string, InternalSession>;

  // A statement issued on the shared connection from inside an open
  // transaction body never completes (single connection behind a mutex), so a
  // dropped executor shows up as 'hung' here instead of a failure message.
  const settle = <T>(p: Promise<T>): Promise<T | 'hung'> =>
    Promise.race([
      p,
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000)),
    ]);

  beforeEach(async () => {
    db = await createDatabaseForTest();
    sessionRepository = new SqliteSessionRepository(db);
    jobQueue = new RealJobQueue(db);
    memory = new Map();
  });

  afterEach(async () => {
    // A dropped executor leaves the transaction open, and destroy() would wait on
    // it forever (bun cannot interrupt a never-settling await), hanging the run
    // instead of failing the test; bound it.
    await Promise.race([db.destroy(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  });

  function createService(options: { withDb: boolean; overrides?: Partial<SessionDeletionDeps> }) {
    return new SessionDeletionService(createMockDeps({
      getSession: (id) => memory.get(id),
      setSession: (id, session) => memory.set(id, session),
      deleteSessionFromMemory: (id) => memory.delete(id),
      sessionRepository,
      jobQueue,
      db: options.withDb ? db : null,
      ...options.overrides,
    }));
  }

  async function seedSession(id: string, opts: { inMemory: boolean }): Promise<void> {
    await sessionRepository.save(buildPersistedWorktreeSession({ id }));
    if (opts.inMemory) {
      memory.set(id, buildInternalWorktreeSession([], { id }));
    }
  }

  async function jobTypes(): Promise<string[]> {
    const rows = await db.selectFrom('jobs').select('type').execute();
    return rows.map((r) => r.type);
  }

  function recordDeleteAndWake(): string[] {
    const events: string[] = [];
    const realDelete = sessionRepository.delete.bind(sessionRepository);
    spyOn(sessionRepository, 'delete').mockImplementation(async (id, executor) => {
      await realDelete(id, executor);
      events.push('delete-resolved');
    });
    spyOn(jobQueue, 'wake').mockImplementation(() => { events.push('wake'); });
    return events;
  }

  describe('deleteSession', () => {
    it('deletes the row and enqueues exactly one cleanup job, waking the queue once after the delete', async () => {
      await seedSession('s-ok', { inMemory: true });
      const events = recordDeleteAndWake();

      expect(await settle(createService({ withDb: true }).deleteSession('s-ok'))).toBe(true);

      expect(await sessionRepository.findById('s-ok')).toBeNull();
      expect(await jobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
      // An enqueue on a transaction emits nothing itself, so the single wake is
      // the post-commit one.
      expect(events).toEqual(['delete-resolved', 'wake']);
    });

    it('rolls the cleanup job back and restores the session in memory when the row delete fails', async () => {
      await seedSession('s-fail', { inMemory: true });
      spyOn(sessionRepository, 'delete').mockRejectedValue(new Error('injected delete failure'));

      expect(await settle(createService({ withDb: true }).deleteSession('s-fail').catch((err: unknown) => err))).toEqual(new Error('injected delete failure'));

      expect(await sessionRepository.findById('s-fail')).not.toBeNull();
      expect(memory.has('s-fail')).toBe(true);
      expect(await jobTypes()).toEqual([]);
    });

    it('without an injected database falls back to the two separate writes and warns once', async () => {
      await seedSession('s-no-db', { inMemory: true });
      const warnSpy = spyOn(rootLogger, 'warn');
      // An earlier file's unrestored spy on the same method is returned as-is with
      // its accumulated calls; count only the calls made from here.
      warnSpy.mockClear();
      try {
        await createService({ withDb: false }).deleteSession('s-no-db');

        expect(await sessionRepository.findById('s-no-db')).toBeNull();
        expect(await jobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
        const fallbackWarns = warnSpy.mock.calls.filter((call) => JSON.stringify(call).includes('not atomic'));
        expect(fallbackWarns).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('forceDeleteSession (orphaned: persisted only)', () => {
    it('deletes the row and enqueues exactly one cleanup job, waking the queue once after the delete', async () => {
      await seedSession('o-ok', { inMemory: false });
      const events = recordDeleteAndWake();

      expect(await settle(createService({ withDb: true }).forceDeleteSession('o-ok'))).toBe(true);

      expect(await sessionRepository.findById('o-ok')).toBeNull();
      expect(await jobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
      expect(events).toEqual(['delete-resolved', 'wake']);
    });

    it('rolls the cleanup job back when the row delete fails', async () => {
      await seedSession('o-fail', { inMemory: false });
      spyOn(sessionRepository, 'delete').mockRejectedValue(new Error('injected delete failure'));

      expect(await settle(createService({ withDb: true }).forceDeleteSession('o-fail').catch((err: unknown) => err))).toEqual(new Error('injected delete failure'));

      expect(await sessionRepository.findById('o-fail')).not.toBeNull();
      expect(await jobTypes()).toEqual([]);
    });

    it('without an injected database falls back to the two separate writes and warns once', async () => {
      await seedSession('o-no-db', { inMemory: false });
      const warnSpy = spyOn(rootLogger, 'warn');
      // An earlier file's unrestored spy on the same method is returned as-is with
      // its accumulated calls; count only the calls made from here.
      warnSpy.mockClear();
      try {
        await createService({ withDb: false }).forceDeleteSession('o-no-db');

        expect(await sessionRepository.findById('o-no-db')).toBeNull();
        expect(await jobTypes()).toEqual([JOB_TYPES.CLEANUP_SESSION_OUTPUTS]);
        const fallbackWarns = warnSpy.mock.calls.filter((call) => JSON.stringify(call).includes('not atomic'));
        expect(fallbackWarns).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    function createCleanupSpies() {
      const processes = mock((_sessionId: string) => {});
      const sweep = createSweepStub();
      const timers = mock((_sessionId: string) => {});
      const persistedTimers = mock(async (_sessionId: string) => {});
      const wakeups = mock(async (_sessionId: string) => {});
      const messages = mock(async (_sessionId: string, _resolver: SessionDataPathResolver) => {});
      const overrides: Partial<SessionDeletionDeps> = {
        getProcessCleanupCallback: () => processes,
        sweepOrphanProcessesImpl: sweep,
        getTimerCleanupCallback: () => timers,
        getPersistedTimerCleanupCallback: () => persistedTimers,
        getConditionalWakeupCleanupCallback: () => wakeups,
        interSessionMessageService: asInterSessionMessageService({ deleteSessionMessages: messages }),
      };
      return { processes, sweep, timers, persistedTimers, wakeups, messages, overrides };
    }

    async function forceDeleteWithSpies(id: string) {
      await seedSession(id, { inMemory: false });
      const spies = createCleanupSpies();
      await createService({ withDb: true, overrides: spies.overrides }).forceDeleteSession(id);
      return spies;
    }

    it('stops the run_process processes of the session', async () => {
      const spies = await forceDeleteWithSpies('o-processes');

      expect(spies.processes.mock.calls).toEqual([['o-processes']]);
    });

    it('sweeps the orphan processes of the session', async () => {
      const spies = await forceDeleteWithSpies('o-sweep');

      expect(spies.sweep.mock.calls.map((call) => call[0])).toEqual(['o-sweep']);
    });

    it('deletes the in-memory timers of the session', async () => {
      const spies = await forceDeleteWithSpies('o-timers');

      expect(spies.timers.mock.calls).toEqual([['o-timers']]);
    });

    it('deletes the conditional wakeups of the session', async () => {
      const spies = await forceDeleteWithSpies('o-wakeups');

      expect(spies.wakeups.mock.calls).toEqual([['o-wakeups']]);
    });

    it('deletes the inter-session message files of the session', async () => {
      const spies = await forceDeleteWithSpies('o-messages');

      expect(spies.messages.mock.calls.map((call) => call[0])).toEqual(['o-messages']);
    });

    it('runs no cleanup when the row delete fails', async () => {
      await seedSession('o-keep', { inMemory: false });
      spyOn(sessionRepository, 'delete').mockRejectedValue(new Error('injected delete failure'));
      const spies = createCleanupSpies();

      const outcome = await settle(
        createService({ withDb: true, overrides: spies.overrides })
          .forceDeleteSession('o-keep')
          .catch((err: unknown) => err),
      );

      expect(outcome).toEqual(new Error('injected delete failure'));

      for (const spy of [spies.processes, spies.sweep, spies.timers, spies.persistedTimers, spies.wakeups, spies.messages]) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('runs the other cleanups, resolves and warns when one cleanup throws', async () => {
      await seedSession('o-throw', { inMemory: false });
      const spies = createCleanupSpies();
      spies.processes.mockImplementation(() => { throw new Error('injected cleanup failure'); });
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();
      try {
        expect(
          await settle(createService({ withDb: true, overrides: spies.overrides }).forceDeleteSession('o-throw')),
        ).toBe(true);

        for (const spy of [spies.sweep, spies.timers, spies.persistedTimers, spies.wakeups, spies.messages]) {
          expect(spy).toHaveBeenCalledTimes(1);
        }
        const failureWarns = warnSpy.mock.calls.filter((call) =>
          JSON.stringify(call).includes('Cleanup after session delete failed'),
        );
        expect(failureWarns).toHaveLength(1);
        expect(JSON.stringify(failureWarns[0])).toContain('o-throw');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('runs the id-only cleanups and skips the sweep for an unreadable row', async () => {
      await seedSession('o-unreadable', { inMemory: false });
      spyOn(sessionRepository, 'findById').mockRejectedValue(
        new DataIntegrityError('session', 'o-unreadable', 'type'),
      );
      const spies = createCleanupSpies();
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();
      try {
        expect(
          await settle(createService({ withDb: true, overrides: spies.overrides }).forceDeleteSession('o-unreadable')),
        ).toBe(true);

        for (const spy of [spies.processes, spies.timers, spies.persistedTimers, spies.wakeups]) {
          expect(spy).toHaveBeenCalledTimes(1);
        }
        expect(spies.sweep).not.toHaveBeenCalled();
        expect(spies.messages).not.toHaveBeenCalled();
        expect(JSON.stringify(warnSpy.mock.calls)).toContain('skipping process sweep');
        expect(JSON.stringify(warnSpy.mock.calls)).toContain('skipping inter-session message cleanup');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('removes timer rows that exist in the database but not in memory', async () => {
      await seedSession('o-timer-rows', { inMemory: false });
      const timerRepository = new SqliteTimerRepository(db);
      await timerRepository.save({
        kind: 'interval',
        id: 'timer-1',
        sessionId: 'o-timer-rows',
        workerId: 'worker-1',
        intervalSeconds: 60,
        action: 'check',
        createdAt: new Date().toISOString(),
        backoffFactor: 1,
        maxIntervalSeconds: 86400,
      });
      const timerManager = new TimerManager(() => {}, timerRepository);

      await createService({
        withDb: true,
        overrides: {
          getTimerCleanupCallback: () => (sessionId) => { timerManager.deleteTimersBySession(sessionId); },
          getPersistedTimerCleanupCallback: () => (sessionId) =>
            timerManager.deletePersistedTimersBySession(sessionId),
        },
      }).forceDeleteSession('o-timer-rows');

      expect(await timerRepository.findAll()).toEqual([]);
    });

    it('succeeds for a session with no timers, wakeups, processes or message directory', async () => {
      await seedSession('o-empty', { inMemory: false });
      const timerManager = new TimerManager(() => {}, new SqliteTimerRepository(db));
      const wakeupManager = new ConditionalWakeupManager(async () => 'delivered' as const);
      const processManager = new InteractiveProcessManager(() => {}, () => {});
      const warnSpy = spyOn(rootLogger, 'warn');
      warnSpy.mockClear();
      try {
        const service = createService({
          withDb: true,
          overrides: {
            getTimerCleanupCallback: () => (sessionId) => { timerManager.deleteTimersBySession(sessionId); },
            getPersistedTimerCleanupCallback: () => (sessionId) =>
              timerManager.deletePersistedTimersBySession(sessionId),
            getConditionalWakeupCleanupCallback: () => async (sessionId) => {
              await wakeupManager.deleteWakeupsBySession(sessionId);
            },
            getProcessCleanupCallback: () => (sessionId) => { processManager.deleteProcessesBySession(sessionId); },
            interSessionMessageService: new InterSessionMessageService(),
          },
        });

        expect(await settle(service.forceDeleteSession('o-empty'))).toBe(true);

        expect(await sessionRepository.findById('o-empty')).toBeNull();
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

describe('SessionDeletionService TODO withdrawal (real DB)', () => {
  let db: Kysely<Database>;
  let sessionRepository: SqliteSessionRepository;
  let todoRepository: SqliteTodoRepository;
  let jobQueue: RealJobQueue;
  let memory: Map<string, InternalSession>;

  const settle = <T>(p: Promise<T>): Promise<T | 'hung'> =>
    Promise.race([p, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000))]);

  beforeEach(async () => {
    db = await createDatabaseForTest();
    sessionRepository = new SqliteSessionRepository(db);
    todoRepository = new SqliteTodoRepository(db);
    jobQueue = new RealJobQueue(db);
    memory = new Map();
  });

  afterEach(async () => {
    await Promise.race([db.destroy(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  });

  /**
   * The three row-delete paths of `deleteRowWithCleanupJob`:
   * - transaction: job queue + scope + db (cleanup enqueue, row delete and withdraw share a transaction)
   * - no-db fallback: job queue + scope, no db handle
   * - early return: no scope (orphaned), with and without a db handle
   */
  const PATHS: Array<{ name: string; withDb: boolean; scope: boolean }> = [
    { name: 'transaction path', withDb: true, scope: true },
    { name: 'no-db fallback path', withDb: false, scope: true },
    { name: 'early-return path with a db handle', withDb: true, scope: false },
    { name: 'early-return path without a db handle', withDb: false, scope: false },
  ];

  function createService(options: { withDb: boolean; scope: boolean }) {
    return new SessionDeletionService(createMockDeps({
      getSession: (id) => memory.get(id),
      setSession: (id, session) => memory.set(id, session),
      deleteSessionFromMemory: (id) => memory.delete(id),
      sessionRepository,
      todoRepository,
      jobQueue,
      db: options.withDb ? db : null,
      getSessionScope: () => (options.scope ? { scope: 'repository', slug: 'test-repo' } : null),
    }));
  }

  async function seedSession(id: string): Promise<void> {
    await sessionRepository.save(buildPersistedWorktreeSession({ id }));
    memory.set(id, buildInternalWorktreeSession([], { id }));
  }

  function todo(id: string, overrides: Partial<CreateTodoParams> = {}): CreateTodoParams {
    return {
      id,
      kind: 'action',
      scope: 'session',
      title: id,
      body: '',
      sessionId: 'doomed',
      createdBy: { userId: 'user-1' },
      assigneeUserId: null,
      ...overrides,
    };
  }

  async function seedTodos(): Promise<void> {
    await todoRepository.create(todo('open-session-action'));
    await todoRepository.create(todo('open-global-action', { scope: 'global' }));
    await todoRepository.create(todo('open-question', { kind: 'question' }));
    await todoRepository.create(todo('done-item'));
    await todoRepository.resolve('done-item', { text: 'ok', resolvedByUserId: 'user-1' });
    await todoRepository.create(todo('survivor-open', { sessionId: 'survivor' }));
  }

  async function statuses(): Promise<Record<string, string>> {
    const all = await todoRepository.list({});
    return Object.fromEntries(all.map((t) => [t.id, t.status]));
  }

  for (const path of PATHS) {
    describe(path.name, () => {
      it('withdraws exactly the open session-scoped items; global, done and other sessions are untouched', async () => {
        await seedSession('doomed');
        await seedTodos();
        const doneBefore = await todoRepository.findById('done-item');

        expect(await settle(createService(path).deleteSession('doomed'))).toBe(true);

        expect(await statuses()).toEqual({
          'open-session-action': 'withdrawn',
          'open-question': 'withdrawn',
          'open-global-action': 'open',
          'done-item': 'done',
          'survivor-open': 'open',
        });
        // Rows are kept; a global item keeps its sessionId as provenance; a done row is byte-identical.
        expect((await todoRepository.findById('open-global-action'))!.sessionId).toBe('doomed');
        expect(await todoRepository.findById('done-item')).toEqual(doneBefore);
        expect(await sessionRepository.findById('doomed')).toBeNull();
      });

      it('deleting a session with no items is a no-op for the list', async () => {
        await seedSession('doomed');
        await todoRepository.create(todo('survivor-open', { sessionId: 'survivor' }));

        expect(await settle(createService(path).deleteSession('doomed'))).toBe(true);

        expect(await statuses()).toEqual({ 'survivor-open': 'open' });
      });

      it("withdraws the session's own attention item, if one is open; a different session's item is untouched", async () => {
        await seedSession('doomed');
        await seedSession('survivor');
        await todoRepository.create(todo(sessionAttentionTodoId('doomed'), { scope: 'global', sessionId: 'doomed' }));
        await todoRepository.create(todo(sessionAttentionTodoId('survivor'), { scope: 'global', sessionId: 'survivor' }));

        expect(await settle(createService(path).deleteSession('doomed'))).toBe(true);

        expect((await statuses())[sessionAttentionTodoId('doomed')]).toBe('withdrawn');
        expect((await statuses())[sessionAttentionTodoId('survivor')]).toBe('open');
      });
    });
  }

  it('forceDeleteSession (orphaned, persisted only) also withdraws', async () => {
    await sessionRepository.save(buildPersistedWorktreeSession({ id: 'doomed' }));
    await seedTodos();

    expect(await settle(createService({ withDb: true, scope: true }).forceDeleteSession('doomed'))).toBe(true);

    expect((await statuses())['open-question']).toBe('withdrawn');
    expect((await statuses())['open-global-action']).toBe('open');
  });

  it('forceDeleteSession also withdraws the session own attention item', async () => {
    await sessionRepository.save(buildPersistedWorktreeSession({ id: 'doomed' }));
    await todoRepository.create(todo(sessionAttentionTodoId('doomed'), { scope: 'global', sessionId: 'doomed' }));

    expect(await settle(createService({ withDb: true, scope: true }).forceDeleteSession('doomed'))).toBe(true);

    expect((await statuses())[sessionAttentionTodoId('doomed')]).toBe('withdrawn');
  });

  it("transaction path: withdrawOpenById's executor is the same transaction object sessionRepository.delete receives", async () => {
    await seedSession('doomed');
    await todoRepository.create(todo(sessionAttentionTodoId('doomed'), { scope: 'global', sessionId: 'doomed' }));

    const deleteSpy = spyOn(sessionRepository, 'delete');
    const withdrawByIdSpy = spyOn(todoRepository, 'withdrawOpenById');

    expect(await settle(createService({ withDb: true, scope: true }).deleteSession('doomed'))).toBe(true);

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(withdrawByIdSpy).toHaveBeenCalledTimes(1);
    const deleteExecutor = deleteSpy.mock.calls[0]?.[1];
    const withdrawByIdExecutor = withdrawByIdSpy.mock.calls[0]?.[1];
    expect(deleteExecutor).toBeDefined();
    expect(withdrawByIdExecutor).toBe(deleteExecutor);
  });

  it('transaction path: a failing withdraw rolls the row delete and the cleanup job back', async () => {
    await seedSession('doomed');
    await seedTodos();
    spyOn(todoRepository, 'withdrawOpenSessionScoped').mockRejectedValue(new Error('injected withdraw failure'));

    const outcome = await settle(createService({ withDb: true, scope: true }).deleteSession('doomed').catch((err: unknown) => err));

    expect(outcome).toEqual(new Error('injected withdraw failure'));
    expect(await sessionRepository.findById('doomed')).not.toBeNull();
    expect(memory.has('doomed')).toBe(true);
    expect((await db.selectFrom('jobs').select('type').execute())).toEqual([]);
    expect((await statuses())['open-question']).toBe('open');
  });

  it('no-db fallback path: a failing attention-item withdrawal after a committed delete does not restore the in-memory session', async () => {
    await seedSession('doomed');
    await todoRepository.create(todo(sessionAttentionTodoId('doomed'), { scope: 'global', sessionId: 'doomed' }));
    const warnSpy = spyOn(rootLogger, 'warn');
    // An earlier file's unrestored spy on the same method is returned as-is
    // with its accumulated calls; count only the calls made from here.
    warnSpy.mockClear();
    spyOn(todoRepository, 'withdrawOpenById').mockRejectedValue(new Error('injected withdraw failure'));

    try {
      expect(await settle(createService({ withDb: false, scope: true }).deleteSession('doomed'))).toBe(true);

      // The row IS gone -- the delete committed before the withdrawal ever
      // ran -- so the in-memory session must NOT be restored.
      expect(await sessionRepository.findById('doomed')).toBeNull();
      expect(memory.has('doomed')).toBe(false);

      const failureWarns = warnSpy.mock.calls.filter((call) =>
        JSON.stringify(call).includes('attention item after a committed delete'),
      );
      expect(failureWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('no-db fallback path: a failing session-scoped withdrawal after a committed delete does not restore the in-memory session', async () => {
    await seedSession('doomed');
    await seedTodos();
    const warnSpy = spyOn(rootLogger, 'warn');
    warnSpy.mockClear();
    spyOn(todoRepository, 'withdrawOpenSessionScoped').mockRejectedValue(new Error('injected withdraw failure'));

    try {
      expect(await settle(createService({ withDb: false, scope: true }).deleteSession('doomed'))).toBe(true);

      expect(await sessionRepository.findById('doomed')).toBeNull();
      expect(memory.has('doomed')).toBe(false);

      const failureWarns = warnSpy.mock.calls.filter((call) =>
        JSON.stringify(call).includes('session-scoped TODO items after a committed delete'),
      );
      expect(failureWarns).toHaveLength(1);
      // The attention-item withdrawal still ran (it is a separate try/catch).
      expect((await statuses())['open-question']).toBe('open');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('transaction path: a failing row delete leaves the items open', async () => {
    await seedSession('doomed');
    await seedTodos();
    spyOn(sessionRepository, 'delete').mockRejectedValue(new Error('injected delete failure'));

    await settle(createService({ withDb: true, scope: true }).deleteSession('doomed').catch((err: unknown) => err));

    expect((await statuses())['open-question']).toBe('open');
    expect((await statuses())['open-session-action']).toBe('open');
  });
});
