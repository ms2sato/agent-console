import { useCallback, useEffect, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Session, AgentActivityState, WorkerActivityInfo, WorktreeDeletionCompletedPayload, Repository } from '@agent-console/shared';
import type { UseWorktreeCreationTasksReturn } from './useWorktreeCreationTasks';
import type { UseWorktreeDeletionTasksReturn } from './useWorktreeDeletionTasks';
import type { UseSessionStopTasksReturn } from './useSessionStopTasks';
import { useAppWsEvent } from './useAppWs';
import { worktreeKeys, sessionKeys, repositoryKeys, artifactKeys, bookmarkKeys } from '../lib/query-keys';
import { becameShared } from '../components/sessions/convertToShared';
import { disconnectSession } from '../lib/worker-websocket';
import { clearDraftsForSession } from './useDraftMessage';
import { updateFavicon, hasAnyAskingWorker } from '../lib/favicon-manager';

/**
 * Query key to invalidate for a session-created event, or null if this
 * session-created event carries no worktree-cache implication (a quick
 * session, or a worktree session that -- despite `repositoryId` being a
 * required field on the wire schema -- was constructed without one).
 */
export function worktreeInvalidationKeyFor(session: Session): ReturnType<typeof worktreeKeys.byRepository> | null {
  if (session.type === 'worktree' && session.repositoryId) {
    return worktreeKeys.byRepository(session.repositoryId);
  }
  return null;
}

interface UseSessionSideEffectsOptions {
  handleSessionsSync: (sessions: Session[], activityStates: WorkerActivityInfo[]) => void;
  handleSessionCreated: (session: Session) => void;
  handleSessionUpdated: (session: Session) => void;
  handleSessionDeleted: (sessionId: string) => void;
  handleSessionPaused: (session: Session) => void;
  handleSessionResumed: (session: Session, activityStates: WorkerActivityInfo[]) => void;
  handleWorkerActivity: (sessionId: string, workerId: string, activityState: AgentActivityState) => void;
  /** The sessions as last applied by the handlers above; read BEFORE a handler replaces the entry. */
  sessionsRef: MutableRefObject<Session[]>;
  workerActivityStates: Record<string, Record<string, AgentActivityState>>;
  worktreeCreationTasks: UseWorktreeCreationTasksReturn;
  worktreeDeletionTasks: UseWorktreeDeletionTasksReturn;
  sessionStopTasks: UseSessionStopTasksReturn;
}

/**
 * Wires up cross-cutting side effects for session lifecycle events.
 *
 * Responsibilities:
 * - Invalidates session validation cache after session CRUD
 * - Disconnects WebSocket on session pause
 * - Invalidates worktree queries on deletion complete
 * - Subscribes to app WebSocket events
 * - Updates favicon based on worker activity
 */
export function useSessionSideEffects({
  handleSessionsSync,
  handleSessionCreated,
  handleSessionUpdated,
  handleSessionDeleted,
  handleSessionPaused,
  handleSessionResumed,
  handleWorkerActivity,
  sessionsRef,
  workerActivityStates,
  worktreeCreationTasks,
  worktreeDeletionTasks,
  sessionStopTasks,
}: UseSessionSideEffectsOptions): void {
  const queryClient = useQueryClient();

  // Invalidate session validation cache so the warning badge stays current
  const invalidateValidation = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: sessionKeys.validation() });
  }, [queryClient]);

  // Wrap session lifecycle handlers to also refresh validation status
  const handleSessionCreatedWithValidation = useCallback((...args: Parameters<typeof handleSessionCreated>) => {
    handleSessionCreated(...args);
    invalidateValidation();
    // A worktree-type session may have been created outside the REST form flow
    // (e.g. MCP delegate_to_worktree), which never fires worktree-creation-completed.
    // React to the authoritative session-created fact instead of relying on that
    // task event, so the dashboard repository card sees the new worktree row.
    const queryKey = worktreeInvalidationKeyFor(args[0]);
    if (queryKey) {
      queryClient.invalidateQueries({ queryKey });
    }
  }, [handleSessionCreated, invalidateValidation, queryClient]);

  const handleSessionDeletedWithValidation = useCallback((sessionId: string) => {
    clearDraftsForSession(sessionId);
    handleSessionDeleted(sessionId);
    invalidateValidation();
    // session-deleted is how a stop normally completes, so a `stop` task
    // succeeds here. For any other task (a pause whose session was deleted by
    // someone else) the target is gone and the task is simply dropped. No-op
    // when no task exists for this session.
    const task = sessionStopTasks.tasks.find((t) => t.sessionId === sessionId);
    if (task?.action === 'stop') {
      sessionStopTasks.markAsSucceeded(sessionId);
    } else {
      sessionStopTasks.removeTask(sessionId);
    }
  }, [handleSessionDeleted, invalidateValidation, sessionStopTasks]);

  const handleSessionUpdatedWithValidation = useCallback((...args: Parameters<typeof handleSessionUpdated>) => {
    handleSessionUpdated(...args);
    invalidateValidation();
  }, [handleSessionUpdated, invalidateValidation]);

  // Resolves stop/pause tasks whose session-side truth (from the sessions-sync
  // snapshot) indicates the task is complete: a `stop` task's session left the
  // list entirely (succeeded), a `pause` task's session left the list (dropped:
  // it was deleted, not paused), or a `pause` task's session is present but now
  // `inactive` (succeeded).
  // This makes WS-reconnect self-healing -- the task-resolution side effect does
  // not depend on the `session-deleted`/`session-paused` events having been
  // observed by this client.
  const handleSessionsSyncWithValidation = useCallback((sessions: Session[], activityStates: WorkerActivityInfo[]) => {
    handleSessionsSync(sessions, activityStates);
    invalidateValidation();
    for (const task of sessionStopTasks.tasks) {
      // Already resolved; the result banner owns its dismissal.
      if (task.status === 'succeeded') continue;
      const session = sessions.find((s) => s.id === task.sessionId);
      if (!session) {
        if (task.action === 'stop') {
          sessionStopTasks.markAsSucceeded(task.sessionId);
        } else {
          sessionStopTasks.removeTask(task.sessionId);
        }
      } else if (task.action === 'pause' && session.status === 'inactive') {
        sessionStopTasks.markAsSucceeded(task.sessionId);
      }
    }
  }, [handleSessionsSync, invalidateValidation, sessionStopTasks]);

  // A conversion to a shared session announces the new owner through the
  // session-paused / session-resumed messages (there is no session-updated for
  // it). The artifacts and bookmarks moved with the session, so the lists the
  // panels already hold are stale; refresh them when a known personal session
  // shows up as shared.
  const invalidateOwnedListsIfConverted = useCallback((next: Session) => {
    const previous = sessionsRef.current.find((s) => s.id === next.id);
    if (!becameShared(previous, next)) return;
    // `list()` is the key the artifacts page reads and a prefix of the
    // per-session key, so one prefix invalidation refreshes both.
    queryClient.invalidateQueries({ queryKey: artifactKeys.list() });
    queryClient.invalidateQueries({ queryKey: bookmarkKeys.list() });
  }, [queryClient, sessionsRef]);

  const handleSessionResumedWithOwnership = useCallback((session: Session, activityStates: WorkerActivityInfo[]) => {
    invalidateOwnedListsIfConverted(session);
    handleSessionResumed(session, activityStates);
  }, [handleSessionResumed, invalidateOwnedListsIfConverted]);

  // Wrap session paused handler to also disconnect lingering worker WebSocket connections
  const handleSessionPausedWithCleanup = useCallback((session: Session) => {
    // Disconnect all worker WebSocket connections for the paused session
    // to prevent them from attempting reconnection to a session that
    // no longer exists in server memory.
    disconnectSession(session.id);
    invalidateOwnedListsIfConverted(session);
    handleSessionPaused(session);
    sessionStopTasks.markAsSucceeded(session.id);
  }, [handleSessionPaused, invalidateOwnedListsIfConverted, sessionStopTasks]);

  // Wrap worktree deletion completed handler to also invalidate worktree queries
  const handleWorktreeDeletionCompleted = useCallback((payload: WorktreeDeletionCompletedPayload) => {
    worktreeDeletionTasks.handleWorktreeDeletionCompleted(payload);
    // Invalidate all worktree queries to refresh dashboard
    queryClient.invalidateQueries({ queryKey: worktreeKeys.root() });
  }, [worktreeDeletionTasks, queryClient]);

  const handleWorkerRestarted = useCallback((sessionId: string, workerId: string, activityState: AgentActivityState) => {
    handleWorkerActivity(sessionId, workerId, activityState);
  }, [handleWorkerActivity]);

  // Targeted, immediate cache patch for a repository's designated-Orchestrator
  // sessions changing. This is a second, independent, always-mounted listener --
  // separate from useRepositoryRegistrySync's onRepositoryUpdated handler
  // (also root-mounted). ActiveSessionsSidebar (which reads
  // Repository.orchestratorSessionIds to render the flag control) is mounted
  // unconditionally from __root.tsx alongside this hook, so this listener
  // must not depend on which route is currently active. It is fine and
  // harmless for both broadcasts to patch the same cache key on the same
  // change -- setQueryData is idempotent per-call.
  const handleOrchestratorDesignationChanged = useCallback((
    repositoryId: string,
    orchestratorSessionIds: string[],
    _changedSessionId: string,
    _action: 'added' | 'removed'
  ) => {
    const queryKey = repositoryKeys.all();
    // No cached data to patch yet -- most likely an in-flight fetch that has
    // not resolved. A single `invalidateQueries` (or `refetchQueries`) call
    // is not enough here: TanStack Query's `Query.fetch()` dedupes by
    // reusing the ALREADY-IN-FLIGHT request's promise whenever
    // `state.data === undefined` (this only changes once data has been
    // fetched at least once), regardless of which QueryClient method
    // triggered it or its `cancelRefetch` option. So one call just attaches
    // to that same in-flight request and can still resolve with its
    // pre-update snapshot, leaving the cache stale for up to the query's
    // staleTime with no further signal to correct it.
    // Invalidate first (awaiting that in-flight request, if any), then
    // explicitly refetch once it has settled -- by then `fetchStatus` is
    // back to idle, so this second call is a genuinely fresh request that
    // reflects the change.
    const invalidateThenRefetch = () => {
      void queryClient.invalidateQueries({ queryKey }).then(() =>
        queryClient.refetchQueries({ queryKey, type: 'all' })
      );
    };

    const cached = queryClient.getQueryData<{ repositories: Repository[] }>(queryKey);
    if (!cached) {
      invalidateThenRefetch();
      return;
    }
    // Cache is populated, but the repository this event names isn't in it yet
    // (e.g. it was registered after the cache was last populated). A direct
    // `setQueryData` patch would silently no-op -- `.map()` finds no matching
    // `r.id` and writes back the same list -- losing the designation change
    // for that repository with no future correction. Unlike the no-cache
    // case above, this query IS populated and (in production) actively
    // observed, so a single `refetchQueries` call is sufficient -- there's
    // no in-flight-fetch race to guard against here, and chaining
    // `invalidateThenRefetch()` would fire a redundant second request
    // (invalidate already triggers a refetch of an active query on its own).
    const matched = cached.repositories.some((r) => r.id === repositoryId);
    if (!matched) {
      void queryClient.refetchQueries({ queryKey, type: 'all' });
      return;
    }
    queryClient.setQueryData<{ repositories: Repository[] } | undefined>(queryKey, (old) => {
      if (!old) return old;
      return {
        repositories: old.repositories.map((r) =>
          r.id === repositoryId ? { ...r, orchestratorSessionIds } : r
        ),
      };
    });
  }, [queryClient]);

  // Subscribe to app WebSocket events for real-time session updates
  useAppWsEvent({
    onSessionsSync: handleSessionsSyncWithValidation,
    onSessionCreated: handleSessionCreatedWithValidation,
    onSessionUpdated: handleSessionUpdatedWithValidation,
    onSessionDeleted: handleSessionDeletedWithValidation,
    onSessionPaused: handleSessionPausedWithCleanup,
    onSessionResumed: handleSessionResumedWithOwnership,
    onWorkerActivity: handleWorkerActivity,
    onWorkerRestarted: handleWorkerRestarted,
    onWorktreeCreationCompleted: worktreeCreationTasks.handleWorktreeCreationCompleted,
    onWorktreeCreationFailed: worktreeCreationTasks.handleWorktreeCreationFailed,
    onWorktreeDeletionCompleted: handleWorktreeDeletionCompleted,
    onWorktreeDeletionFailed: worktreeDeletionTasks.handleWorktreeDeletionFailed,
    onOrchestratorDesignationChanged: handleOrchestratorDesignationChanged,
  });

  // Update favicon based on worker activity states
  useEffect(() => {
    updateFavicon(hasAnyAskingWorker(workerActivityStates));
  }, [workerActivityStates]);
}
