import { useNavigate, useLocation } from '@tanstack/react-router';
import { useRef, useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { AgentActivityState, WorktreeDeletionTask, Session, RestartAllAgentsResponse } from '@agent-console/shared';
import type { WorktreeCreationTask } from '../../lib/worktree-creation-task';
import type { SessionFilterMode } from '../../types/session-filter';
import {
  restartAllAgentWorkers,
  fetchRepositories,
  raiseOrchestratorDesignation,
  clearOrchestratorDesignation,
} from '../../lib/api';
import { repositoryKeys } from '../../lib/query-keys';
import { useAuth } from '../../lib/auth';
import { CreatorBadge, useCreatorBadgeVisible } from '../sessions/CreatorBadge';
import { logger } from '../../lib/logger';
import { ChevronLeftIcon, ChevronRightIcon, ChevronDownIcon, AlertCircleIcon, RefreshIcon, FlagIcon, StopIcon } from '../Icons';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { ErrorDialog, useErrorDialog } from '../ui/error-dialog';
import { EndSessionDialog } from '../sessions/EndSessionDialog';
import { Spinner } from '../ui/Spinner';
import { ActivityIndicator } from './ActivityIndicator';
import type { SessionWithActivity } from '../../hooks/useActiveSessionsWithActivity';
import type { SessionViewMode } from '../../hooks/useSessionViewMode';
import { buildSessionTree, type SessionTreeNode } from './session-tree';
import { groupSessionsByRepository, getGroupAggregateActivityState } from './group-sessions-by-repository';
import { getPersistedGroupCollapsed, persistGroupCollapsed } from './session-group-collapse-storage';
import {
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_COLLAPSED_WIDTH,
} from '../../hooks/useSidebarState';

interface ActiveSessionsSidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  sessions: SessionWithActivity[];
  width: number;
  onWidthChange: (width: number) => void;
  /** Worktree creation tasks in progress, completed, or failed */
  creationTasks?: WorktreeCreationTask[];
  /** Called to remove a creation task (e.g., after navigating to completed session) */
  onRemoveCreationTask?: (taskId: string) => void;
  /** Worktree deletion tasks in progress, completed, or failed */
  worktreeDeletionTasks?: WorktreeDeletionTask[];
  /** Called to remove a worktree deletion task */
  onRemoveWorktreeDeletionTask?: (taskId: string) => void;
  /** Paused sessions available for resume */
  pausedSessions?: Session[];
  /** Called when user clicks to resume a paused session */
  onResumeSession?: (sessionId: string) => void | Promise<void>;
  /** Hide the drag-to-resize handle (used in mobile drawer mode) */
  hideResizeHandle?: boolean;
  /** Session filter state — when provided, shows filter toggle UI */
  sessionFilter?: {
    mode: SessionFilterMode;
    onChange: (mode: SessionFilterMode) => void;
  };
  /** Session view mode (flat / tree) — when provided, shows the view toggle UI */
  sessionViewMode?: {
    mode: SessionViewMode;
    onChange: (mode: SessionViewMode) => void;
  };
  /**
   * Ids of every known session before the mine/shared filter. Lets the tree tell
   * an orphan whose parent is hidden by the filter from one whose parent is gone.
   */
  allSessionIds?: ReadonlySet<string>;
}

const TREE_INDENT_PX = 12;

/** Why an orphan root's parent is not shown above it in the tree. */
type ParentState = 'gone' | 'paused' | 'hidden';

const PARENT_STATE_BADGE: Record<ParentState, { text: string; title: string }> = {
  gone: { text: 'parent gone', title: 'The parent session no longer exists.' },
  paused: { text: 'parent paused', title: 'The parent session is paused.' },
  hidden: { text: 'parent hidden', title: 'the parent session is not shown in this list (hidden by the filter, or it has no active worker)' },
};

const VIEW_MODE_OPTIONS: ReadonlyArray<{ mode: SessionViewMode; label: string }> = [
  { mode: 'flat', label: 'Flat' },
  { mode: 'tree', label: 'Tree' },
];

/**
 * Format the "Restart All Agents" result into a human-readable status message.
 *
 * `skipped` must be distinguished from the empty-database case:
 * `restarted === 0 && failed === 0` no longer implies "no agent workers
 * exist" -- it can also mean every candidate worker was skipped (e.g.
 * all-terminal sessions, or dormant/idle-evicted embedded agents).
 * These two cases must not render byte-identical text.
 */
export function formatRestartMessage(data: RestartAllAgentsResponse): string {
  const { restarted, failed, skipped } = data;
  if (restarted === 0 && failed === 0 && skipped === 0) {
    return 'No agent workers found.';
  }
  if (restarted === 0 && failed === 0) {
    return `No workers needed restarting (${skipped} skipped).`;
  }
  if (failed === 0 && skipped === 0) {
    return `Restarted ${restarted} agent${restarted > 1 ? 's' : ''}.`;
  }
  if (failed === 0) {
    return `Restarted ${restarted}, skipped ${skipped}.`;
  }
  if (skipped === 0) {
    return `Restarted ${restarted}, failed ${failed}.`;
  }
  return `Restarted ${restarted}, failed ${failed}, skipped ${skipped}.`;
}

/**
 * Get display info for a session.
 * - Worktree: repository name (primary), branch/title (secondary)
 * - Quick: "Quick Session" (primary), path (secondary)
 */
function getSessionDisplayInfo(session: SessionWithActivity['session']): {
  primary: string;
  secondary: string;
  tooltip: string;
} {
  if (session.type === 'worktree') {
    const primary = session.repositoryName;
    const secondary = session.title || session.worktreeId;
    return {
      primary,
      secondary,
      tooltip: `${primary} / ${secondary}`,
    };
  }

  // Quick session
  const path = session.locationPath;
  // Truncate path for display, show full in tooltip
  const displayPath = path.replace(/^\/Users\/[^/]+/, '~');
  return {
    primary: 'Quick Session',
    secondary: displayPath,
    tooltip: `Quick Session: ${path}`,
  };
}

function getActivityLabel(state: AgentActivityState): string {
  switch (state) {
    case 'asking':
      return 'Waiting for input';
    case 'idle':
      return 'Idle';
    case 'active':
      return 'Working';
    case 'unknown':
      return 'Unknown';
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

interface SessionItemProps {
  sessionWithActivity: SessionWithActivity;
  collapsed: boolean;
  isActive: boolean;
  onClick: () => void;
  /**
   * This session's repository's currently-designated set of Orchestrator
   * session ids. `undefined` when unknown (repositories not loaded yet, or
   * this session's repository has no entry); an empty array when the
   * repository has no designation. Several sessions of one repository may
   * be designated at once. Only meaningful for `session.type === 'worktree'`
   * -- the flag control is never shown for quick sessions, mirroring the
   * server's own precondition that a quick session can never hold the
   * designation.
   */
  orchestratorSessionIds?: string[];
}

function SessionItem({ sessionWithActivity, collapsed, isActive, onClick, orchestratorSessionIds }: SessionItemProps) {
  const { session, activityState } = sessionWithActivity;
  const { primary, secondary, tooltip } = getSessionDisplayInfo(session);
  const showCreatorUsername = useCreatorBadgeVisible(session.createdByUsername);
  const label = getActivityLabel(activityState);
  const isOrphaned = session.recoveryState === 'orphaned';
  const sharedSuffix = session.isShared ? ' [Shared]' : '';
  const orphanedTooltip = isOrphaned
    ? `${tooltip} (Unrecoverable)${sharedSuffix}`
    : `${tooltip}${sharedSuffix}`;

  const isWorktreeSession = session.type === 'worktree';
  const isOrchestratorFlagLit = isWorktreeSession && (orchestratorSessionIds?.includes(session.id) ?? false);
  // True only when this session is the SOLE remaining designation on its
  // repository -- the case where clearing it leaves the repository with no
  // designated Orchestrator at all.
  const isLastDesignation =
    isOrchestratorFlagLit && orchestratorSessionIds !== undefined && orchestratorSessionIds.length === 1;

  // Transient, visible feedback for a failed raise/clear request -- mirrors
  // ActiveSessionsSidebar's own `restartMutation` onError pattern (timed
  // message + Error-message fallback) rather than only logging, since a
  // silent re-enable of the button gives the user no indication that a
  // network error or a server rejection (e.g. 403 for a non-owner in
  // multi-user `all` mode) occurred.
  const [orchestratorFlagError, setOrchestratorFlagError] = useState<string | null>(null);

  // This dialog gates a DELETE that would leave the repository with NO
  // designated Orchestrator at all -- which breaks labeled-Issue webhook
  // routing and the fallback-notification path until someone re-designates.
  // That consequence only holds when this session is the LAST designation
  // on its repository; removing one of several is dialog-free, because the
  // repository still has at least one designated Orchestrator afterward.
  // The add path is always dialog-free (unchanged).
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  // Raise/clear mutations for the Orchestrator-designation flag control.
  // No manual cache patch on success: the server's `orchestrator-designation-changed`
  // WS broadcast (handled in useSessionSideEffects.ts) patches the
  // repositories cache for every connected client, including this one.
  const raiseOrchestratorMutation = useMutation({
    mutationFn: () => raiseOrchestratorDesignation(session.id),
    onError: (err) => {
      logger.error('Failed to set Orchestrator designation:', err);
      const message = err instanceof Error ? err.message : 'Failed to set Orchestrator designation.';
      setOrchestratorFlagError(message);
      setTimeout(() => setOrchestratorFlagError(null), 5000);
    },
  });
  const clearOrchestratorMutation = useMutation({
    mutationFn: () => clearOrchestratorDesignation(session.id),
    onSuccess: () => {
      setClearConfirmOpen(false);
    },
    onError: (err) => {
      logger.error('Failed to clear Orchestrator designation:', err);
      const message = err instanceof Error ? err.message : 'Failed to clear Orchestrator designation.';
      setOrchestratorFlagError(message);
      setTimeout(() => setOrchestratorFlagError(null), 5000);
      setClearConfirmOpen(false);
    },
  });
  const orchestratorFlagPending = raiseOrchestratorMutation.isPending || clearOrchestratorMutation.isPending;

  const handleOrchestratorFlagClick = (e: React.MouseEvent) => {
    // Must not also trigger the row's own onClick (navigate to the session).
    e.stopPropagation();
    if (!isOrchestratorFlagLit) {
      raiseOrchestratorMutation.mutate();
    } else if (isLastDesignation) {
      setClearConfirmOpen(true);
    } else {
      clearOrchestratorMutation.mutate();
    }
  };

  const orchestratorFlagButton = isWorktreeSession ? (
    <button
      type="button"
      data-orchestrator-flag
      data-orchestrator-flag-lit={isOrchestratorFlagLit ? 'true' : 'false'}
      data-testid={`orchestrator-flag-${session.id}`}
      onClick={handleOrchestratorFlagClick}
      disabled={orchestratorFlagPending}
      // top offset must be derived from the TEXT column's own reference frame,
      // not the icon column's box stack. The icon column has mt-1.5 + gap-1
      // between its two rows, but the text column has neither -- its row 2
      // starts exactly where row 1's line-height ends. So the correct offset
      // is just: button padding p-3 (0.75rem) + row-1 line-height text-sm
      // (1.25rem) = 2rem, the point where text-column row 2 begins. The
      // flag's own box (w-4 h-4 = 1rem) and text-xs's line-height (also 1rem)
      // are the same height, so placing top at that point makes the two
      // boxes coincide exactly. Update this expression, not a bare number,
      // if button padding or row-1's text size/line-height changes.
      className={`absolute left-3 top-[calc(0.75rem_+_1.25rem)] w-4 h-4 flex items-center justify-center rounded transition-colors disabled:opacity-50 ${
        isOrchestratorFlagLit
          ? 'text-amber-400 hover:text-amber-300'
          : 'text-gray-600 hover:text-gray-400'
      }`}
      title={
        isOrchestratorFlagLit
          ? 'Remove this session from the Orchestrator designation for this repository'
          : 'Add this session to the Orchestrator designation for this repository'
      }
    >
      <FlagIcon className="w-3 h-3" filled={isOrchestratorFlagLit} />
      {orchestratorFlagError && (
        <span className="absolute top-full left-0 mt-1 max-w-[8rem] break-words text-xs bg-slate-800 text-red-300 px-2 py-1 rounded shadow-lg border border-slate-700 z-50">
          {orchestratorFlagError}
        </span>
      )}
    </button>
  ) : null;

  if (collapsed) {
    return (
      <button
        onClick={onClick}
        className={`w-full p-3 flex justify-center hover:bg-slate-800 transition-colors ${
          isActive ? 'bg-slate-800' : ''
        }`}
        title={isOrphaned ? orphanedTooltip : `${tooltip} (${label})${sharedSuffix}`}
      >
        {isOrphaned ? (
          <AlertCircleIcon className="w-3 h-3 text-red-400" />
        ) : (
          <ActivityIndicator state={activityState} />
        )}
      </button>
    );
  }

  return (
    // Wrapping <div> (not a <button>) holds the row <button> and the
    // Orchestrator-flag <button> as siblings -- a <button> can never be a
    // DOM descendant of another <button> (invalid HTML), so the flag control
    // must live outside the row button's boundary rather than nested inside it.
    <div className="relative">
      <button
        onClick={onClick}
        className={`relative w-full p-3 text-left hover:bg-slate-800 transition-colors ${
          isActive ? 'bg-slate-800' : ''
        }`}
        title={orphanedTooltip}
      >
        <CreatorBadge
          createdBy={session.createdBy}
          createdByUsername={session.createdByUsername}
          positionClassName="absolute top-2 right-2"
        />
        <div className="flex items-start gap-2">
          <div className="w-4 shrink-0 flex flex-col items-center mt-1.5 gap-1">
            <div className="w-4 h-4 flex items-center justify-center">
              {isOrphaned ? (
                <AlertCircleIcon className="w-3 h-3 text-red-400" />
              ) : (
                <ActivityIndicator state={activityState} />
              )}
            </div>
            {isWorktreeSession && (
              <span className="w-4 h-4" aria-hidden="true" data-orchestrator-flag-spacer />
            )}
          </div>
          <div className={`min-w-0 flex-1 ${showCreatorUsername ? 'pr-20' : ''}`}>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`text-sm font-medium truncate ${isOrphaned ? 'text-gray-500 line-through' : 'text-gray-300'}`}>
                {primary}
              </span>
              {session.isShared && (
                <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide px-1.5 py-0.5 rounded bg-indigo-900 text-indigo-300">
                  Shared
                </span>
              )}
            </div>
            <div className={`text-xs truncate ${isOrphaned ? 'text-red-400' : 'text-gray-500'}`}>
              {isOrphaned ? 'Unrecoverable' : secondary}
            </div>
          </div>
        </div>
      </button>
      {orchestratorFlagButton}
      {isWorktreeSession && (
        <ConfirmDialog
          open={clearConfirmOpen}
          onOpenChange={setClearConfirmOpen}
          title={`Clear Orchestrator designation for ${session.repositoryName}?`}
          description="This repository will have no designated Orchestrator; labeled-Issue webhooks and fallback notifications will not be delivered until one is set."
          confirmLabel="Clear"
          variant="danger"
          onConfirm={() => clearOrchestratorMutation.mutate()}
          isLoading={clearOrchestratorMutation.isPending}
        />
      )}
    </div>
  );
}

interface WorktreeCreationTaskItemProps {
  task: WorktreeCreationTask;
  collapsed: boolean;
  isActive: boolean;
  onClick: () => void;
}

function WorktreeCreationTaskItem({ task, collapsed, isActive, onClick }: WorktreeCreationTaskItemProps) {
  const isFailed = task.status === 'failed';
  const isCompleted = task.status === 'completed';

  // Same layout as SessionItem: primary (repo name), secondary (status/title)
  const primary = task.repositoryName;
  const secondary = isFailed
    ? 'Failed'
    : isCompleted
      ? `New: ${task.sessionTitle ?? 'Session'}`
      : 'Creating...';
  const tooltip = `${primary} - ${secondary}`;

  // Render icon/indicator based on status
  const renderIndicator = (className?: string) => {
    if (isFailed) {
      return <AlertCircleIcon className={`w-3 h-3 text-red-400 ${className ?? ''}`} />;
    }
    if (isCompleted) {
      return (
        <span className={`inline-block w-3 h-3 bg-green-500 rounded-full ${className ?? ''}`} />
      );
    }
    return <Spinner size="sm" className={`text-blue-400 ${className ?? ''}`} />;
  };

  if (collapsed) {
    return (
      <button
        onClick={onClick}
        className={`w-full p-3 flex justify-center hover:bg-slate-800 transition-colors ${
          isActive ? 'bg-slate-800' : ''
        }`}
        title={tooltip}
      >
        {renderIndicator()}
      </button>
    );
  }

  return (
    <button
      onClick={onClick}
      className={`w-full p-3 text-left hover:bg-slate-800 transition-colors ${
        isActive ? 'bg-slate-800' : ''
      }`}
      title={tooltip}
    >
      <div className="flex items-start gap-2">
        {renderIndicator('mt-1.5 shrink-0')}
        <div className="min-w-0 flex-1">
          <div className="text-gray-300 text-sm font-medium truncate">{primary}</div>
          <div className={`text-xs truncate ${isFailed ? 'text-red-400' : isCompleted ? 'text-green-400' : 'text-gray-500'}`}>
            {secondary}
          </div>
        </div>
      </div>
    </button>
  );
}

interface WorktreeDeletionTaskItemProps {
  task: WorktreeDeletionTask;
  collapsed: boolean;
  isActive: boolean;
  onClick: () => void;
}

function WorktreeDeletionTaskItem({ task, collapsed, isActive, onClick }: WorktreeDeletionTaskItemProps) {
  const isFailed = task.status === 'failed';
  const isCompleted = task.status === 'completed';

  // Same layout as SessionItem
  const primary = task.sessionTitle || 'Worktree Session';
  const secondary = isFailed
    ? 'Delete failed'
    : isCompleted
      ? 'Deleted'
      : 'Deleting...';
  const tooltip = `${primary} - ${secondary}`;

  // Render icon/indicator based on status
  const renderIndicator = (className?: string) => {
    if (isFailed) {
      return <AlertCircleIcon className={`w-3 h-3 text-red-400 ${className ?? ''}`} />;
    }
    if (isCompleted) {
      return (
        <span className={`inline-block w-3 h-3 bg-gray-500 rounded-full ${className ?? ''}`} />
      );
    }
    // Deleting - show red spinner
    return <Spinner size="sm" className={`text-red-400 ${className ?? ''}`} />;
  };

  if (collapsed) {
    return (
      <button
        onClick={onClick}
        className={`w-full p-3 flex justify-center hover:bg-slate-800 transition-colors ${
          isActive ? 'bg-slate-800' : ''
        }`}
        title={tooltip}
      >
        {renderIndicator()}
      </button>
    );
  }

  return (
    <button
      onClick={onClick}
      className={`w-full p-3 text-left hover:bg-slate-800 transition-colors ${
        isActive ? 'bg-slate-800' : ''
      }`}
      title={tooltip}
    >
      <div className="flex items-start gap-2">
        {renderIndicator('mt-1.5 shrink-0')}
        <div className="min-w-0 flex-1">
          <div className="text-gray-400 text-sm font-medium truncate line-through">{primary}</div>
          <div className={`text-xs truncate ${isFailed ? 'text-red-400' : 'text-gray-500'}`}>
            {secondary}
          </div>
        </div>
      </div>
    </button>
  );
}

interface PausedSessionItemProps {
  session: Session;
  collapsed: boolean;
  onClick: () => void;
  /** Opens the End Session confirmation; only offered in the expanded row. */
  onEnd: () => void;
}

function PausedSessionItem({ session, collapsed, onClick, onEnd }: PausedSessionItemProps) {
  const { primary, secondary, tooltip } = getSessionDisplayInfo(session);
  const isOrphaned = session.recoveryState === 'orphaned';

  if (collapsed) {
    return (
      <button
        onClick={onClick}
        className="w-full p-3 flex justify-center hover:bg-slate-800 transition-colors"
        title={isOrphaned ? `${tooltip} (Unrecoverable)` : `${tooltip} (Paused)`}
      >
        {isOrphaned ? (
          <AlertCircleIcon className="w-3 h-3 text-red-400 shrink-0" />
        ) : (
          <span className="inline-block w-2 h-2 rounded-full bg-gray-600 shrink-0" />
        )}
      </button>
    );
  }

  return (
    <div className="flex items-stretch hover:bg-slate-800 transition-colors">
      <button
        onClick={onClick}
        className="flex-1 min-w-0 p-3 text-left"
        title={isOrphaned ? `${tooltip} (Unrecoverable)` : tooltip}
      >
        <div className="flex items-start gap-2">
          {isOrphaned ? (
            <AlertCircleIcon className="w-3 h-3 text-red-400 shrink-0 mt-1.5" />
          ) : (
            <span className="inline-block w-2 h-2 rounded-full bg-gray-600 shrink-0 mt-1.5" />
          )}
          <div className="min-w-0 flex-1">
            <div className={`text-sm font-medium truncate ${isOrphaned ? 'text-gray-500 line-through' : 'text-gray-400'}`}>
              {primary}
            </div>
            <div className={`text-xs truncate ${isOrphaned ? 'text-red-400' : 'text-gray-600'}`}>
              {isOrphaned ? 'Unrecoverable' : secondary}
            </div>
          </div>
        </div>
      </button>
      <button
        type="button"
        aria-label={`End session ${primary}`}
        title="End session"
        onClick={(e) => {
          e.stopPropagation();
          onEnd();
        }}
        className="shrink-0 px-3 text-gray-500 hover:text-red-400"
      >
        <StopIcon className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export function ActiveSessionsSidebar({
  collapsed,
  onToggle,
  sessions,
  width,
  onWidthChange,
  creationTasks = [],
  onRemoveCreationTask,
  worktreeDeletionTasks = [],
  onRemoveWorktreeDeletionTask,
  pausedSessions = [],
  onResumeSession,
  hideResizeHandle,
  sessionFilter,
  sessionViewMode,
  allSessionIds,
}: ActiveSessionsSidebarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { sharedAccountsAvailable } = useAuth();
  const [isResizing, setIsResizing] = useState(false);
  const [pausedExpanded, setPausedExpanded] = useState(false);
  const [endingPausedSession, setEndingPausedSession] = useState<Session | null>(null);
  const { errorDialogProps, showError } = useErrorDialog();
  const sidebarRef = useRef<HTMLDivElement>(null);

  // Repository data, needed only to know each repository's currently
  // designated set of Orchestrator sessions for the flag control below.
  // TanStack Query dedupes this against any other component in the tree
  // already holding the same query key.
  const { data: reposData } = useQuery({
    queryKey: repositoryKeys.all(),
    queryFn: fetchRepositories,
  });
  const repoOrchestratorSessionMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const repo of reposData?.repositories ?? []) {
      map.set(repo.id, repo.orchestratorSessionIds);
    }
    return map;
  }, [reposData]);
  const orchestratorSessionIdsFor = useCallback(
    (session: SessionWithActivity['session']): string[] | undefined =>
      session.type === 'worktree' && session.repositoryId
        ? repoOrchestratorSessionMap.get(session.repositoryId)
        : undefined,
    [repoOrchestratorSessionMap]
  );

  // Repository grouping. `sessions` is already the mine/shared-filtered
  // list by the time it reaches this component (see routes/__root.tsx), so
  // grouping here is inherently filter-then-group: a repository with zero
  // visible sessions never produces a group.
  const sessionGroups = useMemo(() => groupSessionsByRepository(sessions), [sessions]);
  const [groupCollapsedOverrides, setGroupCollapsedOverrides] = useState<Record<string, boolean>>({});
  const isGroupCollapsed = useCallback(
    (groupKey: string): boolean =>
      groupKey in groupCollapsedOverrides
        ? groupCollapsedOverrides[groupKey]
        : getPersistedGroupCollapsed(groupKey),
    [groupCollapsedOverrides]
  );
  const toggleGroup = useCallback((groupKey: string) => {
    setGroupCollapsedOverrides((prev) => {
      const current = groupKey in prev ? prev[groupKey] : getPersistedGroupCollapsed(groupKey);
      const next = !current;
      persistGroupCollapsed(groupKey, next);
      return { ...prev, [groupKey]: next };
    });
  }, []);
  const isTreeView = sessionViewMode?.mode === 'tree';
  const sessionTree = useMemo(
    () => (isTreeView ? buildSessionTree(sessions) : []),
    [isTreeView, sessions]
  );
  // Paused wins over hidden: a paused parent is also in the unfiltered list. "Hidden" is deliberately loose: it
  // covers a parent hidden by the filter AND a parent in the unfiltered list that has no active worker (and so no
  // activity state); telling them apart would need the activity map.
  const resolveParentState = (parentSessionId: string | undefined): ParentState => {
    if (parentSessionId === undefined) return 'gone';
    if (pausedSessions.some((paused) => paused.id === parentSessionId)) return 'paused';
    if (
      allSessionIds?.has(parentSessionId) &&
      !sessions.some(({ session }) => session.id === parentSessionId)
    ) {
      return 'hidden';
    }
    return 'gone';
  };
  // Ids of tree nodes whose subtree is collapsed. Not persisted.
  const [collapsedTreeNodes, setCollapsedTreeNodes] = useState<ReadonlySet<string>>(new Set());
  const toggleTreeNode = useCallback((sessionId: string) => {
    setCollapsedTreeNodes((prev) => {
      const next = new Set(prev);
      if (!next.delete(sessionId)) next.add(sessionId);
      return next;
    });
  }, []);
  const currentWidthRef = useRef(width);
  // Keep ref in sync with prop (no useEffect needed for simple ref sync)
  currentWidthRef.current = width;

  // Store cleanup function for event listeners to handle unmount during resize
  const cleanupFnRef = useRef<(() => void) | null>(null);

  // Cleanup event listeners on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (cleanupFnRef.current) {
        cleanupFnRef.current();
      }
    };
  }, []);

  // Extract current session ID from path if on session page
  const currentSessionId = location.pathname.startsWith('/sessions/')
    ? location.pathname.split('/')[2]
    : null;

  // Extract current task ID from path if on task detail page
  const currentCreationTaskId = location.pathname.startsWith('/worktree-creation-tasks/')
    ? location.pathname.split('/')[2]
    : null;

  // Extract current deletion task ID from path if on deletion task detail page
  const currentDeletionTaskId = location.pathname.startsWith('/worktree-deletion-tasks/')
    ? location.pathname.split('/')[2]
    : null;

  const handleSessionClick = (sessionId: string) => {
    navigate({ to: '/sessions/$sessionId', params: { sessionId } });
  };

  const handleCreationTaskClick = (task: WorktreeCreationTask) => {
    switch (task.status) {
      case 'completed':
        if (task.sessionId) {
          // Navigate to session and remove task
          navigate({ to: '/sessions/$sessionId', params: { sessionId: task.sessionId } });
          onRemoveCreationTask?.(task.id);
        } else {
          // Completed but no session - navigate to task detail page
          navigate({ to: '/worktree-creation-tasks/$taskId', params: { taskId: task.id } });
        }
        break;
      case 'creating':
      case 'failed':
        // Navigate to task detail page
        navigate({ to: '/worktree-creation-tasks/$taskId', params: { taskId: task.id } });
        break;
      default: {
        const _exhaustive: never = task.status;
        throw new Error(`Unhandled task status: ${_exhaustive}`);
      }
    }
  };

  const handleDeletionTaskClick = (task: WorktreeDeletionTask) => {
    switch (task.status) {
      case 'deleting':
      case 'failed':
        // Navigate to task detail page
        navigate({ to: '/worktree-deletion-tasks/$taskId', params: { taskId: task.id } });
        break;
      case 'completed':
        // Dismiss on click
        onRemoveWorktreeDeletionTask?.(task.id);
        break;
      default: {
        const _exhaustive: never = task.status;
        throw new Error(`Unhandled deletion task status: ${_exhaustive}`);
      }
    }
  };

  const handlePausedSessionClick = async (sessionId: string) => {
    try {
      await onResumeSession?.(sessionId);
    } catch (error) {
      logger.error('Failed to resume session:', error);
      showError('Resume Failed', error instanceof Error ? error.message : 'Failed to resume session');
      return; // Do not navigate if resume failed
    }
    navigate({ to: '/sessions/$sessionId', params: { sessionId } });
  };

  const handleResizeMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (collapsed) return;

      e.preventDefault();
      setIsResizing(true);
      const startX = e.clientX;
      const startWidth = currentWidthRef.current;

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        const newWidth = Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, startWidth + delta)
        );
        // Update DOM directly, no React state update
        currentWidthRef.current = newWidth;
        if (sidebarRef.current) {
          sidebarRef.current.style.width = `${newWidth}px`;
        }
      };

      const cleanup = () => {
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        cleanupFnRef.current = null;
      };

      const handleMouseUp = () => {
        setIsResizing(false);
        cleanup();
        // Now persist the final width to React state and localStorage
        onWidthChange(currentWidthRef.current);
      };

      // Store cleanup function for potential unmount during resize
      cleanupFnRef.current = cleanup;

      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    [collapsed, onWidthChange]
  );

  // Calculate the actual width to use
  const sidebarWidth = collapsed ? SIDEBAR_COLLAPSED_WIDTH : width;

  // Restart all agents state
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);
  const [restartMessage, setRestartMessage] = useState<string | null>(null);

  const restartMutation = useMutation({
    mutationFn: restartAllAgentWorkers,
    onSuccess: (data) => {
      setRestartConfirmOpen(false);
      setRestartMessage(formatRestartMessage(data));
      setTimeout(() => setRestartMessage(null), 3000);
    },
    onError: (err) => {
      setRestartConfirmOpen(false);
      const message = err instanceof Error ? err.message : 'Failed to restart agents.';
      setRestartMessage(message);
      setTimeout(() => setRestartMessage(null), 5000);
    },
  });

  const renderTreeNodes = (nodes: SessionTreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const { session, activityState } = node.item;
      const hasChildren = node.children.length > 0;
      const expanded = !collapsedTreeNodes.has(session.id);
      const { primary } = getSessionDisplayInfo(session);
      return (
        <div key={session.id}>
          <div
            role="listitem"
            aria-level={depth + 1}
            data-depth={depth}
            data-session-id={session.id}
            className="flex items-stretch"
            style={{ paddingLeft: depth * TREE_INDENT_PX }}
          >
            {hasChildren ? (
              <button
                type="button"
                onClick={() => toggleTreeNode(session.id)}
                aria-expanded={expanded}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} children of ${primary}`}
                className="shrink-0 w-5 flex items-center justify-center text-gray-500 hover:text-gray-300"
              >
                <ChevronDownIcon className={`w-3 h-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
              </button>
            ) : (
              <span className="shrink-0 w-5" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <SessionItem
                sessionWithActivity={{ session, activityState }}
                collapsed={false}
                isActive={session.id === currentSessionId}
                onClick={() => handleSessionClick(session.id)}
                orchestratorSessionIds={orchestratorSessionIdsFor(session)}
              />
              {node.orphan && (() => {
                const badge = PARENT_STATE_BADGE[resolveParentState(session.parentSessionId)];
                return (
                  <div className="px-3 pb-1.5 -mt-1">
                    <span
                      className="text-[10px] font-medium uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-800 text-gray-400"
                      title={badge.title}
                    >
                      {badge.text}
                    </span>
                  </div>
                );
              })()}
            </div>
          </div>
          {hasChildren && expanded && renderTreeNodes(node.children, depth + 1)}
        </div>
      );
    });

  return (
    <aside
      ref={sidebarRef}
      aria-label="Active sessions"
      className={`bg-slate-900 border-r border-slate-700 flex flex-col h-full shrink-0 relative ${
        isResizing ? '' : 'transition-all duration-200'
      }`}
      style={{ width: sidebarWidth }}
    >
      {/* Header */}
      <div
        className={`flex items-center border-b border-slate-700 shrink-0 ${
          collapsed ? 'justify-center p-2' : 'justify-between px-3 py-2'
        }`}
      >
        {!collapsed && (
          <div className="flex items-center gap-1.5">
            <span className="text-gray-400 text-xs font-medium uppercase tracking-wider">
              Active Sessions
            </span>
            <button
              type="button"
              onClick={() => setRestartConfirmOpen(true)}
              className="p-0.5 text-gray-500 hover:text-white hover:bg-slate-800 rounded transition-colors relative"
              title="Restart all agents"
            >
              <RefreshIcon className="w-3 h-3" />
              {restartMessage && (
                <span className="absolute top-full left-0 mt-1 whitespace-nowrap text-xs bg-slate-800 text-slate-200 px-2 py-1 rounded shadow-lg border border-slate-700 z-50">
                  {restartMessage}
                </span>
              )}
            </button>
          </div>
        )}
        <button
          onClick={onToggle}
          className="p-1 text-gray-400 hover:text-white hover:bg-slate-800 rounded transition-colors"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? (
            <ChevronRightIcon className="w-4 h-4" />
          ) : (
            <ChevronLeftIcon className="w-4 h-4" />
          )}
        </button>
      </div>
      <ConfirmDialog
        open={restartConfirmOpen}
        onOpenChange={setRestartConfirmOpen}
        title="Restart All Agents"
        description="This will restart every active agent worker across all sessions, both terminal agents (such as Claude Code) and embedded agents. Conversations continue by default; an agent that never received its initial task is restarted with it instead. Plain terminal (shell) workers are left running."
        confirmLabel="Restart All"
        onConfirm={() => restartMutation.mutate()}
        isLoading={restartMutation.isPending}
      />

      {/* Session filter / view-mode toggles (each shown when its prop is provided) */}
      {!collapsed && (sessionFilter || sessionViewMode) && (
        <div className="flex items-center gap-1 px-3 py-1.5 border-b border-slate-700 shrink-0">
          {sessionFilter && (<>
          <button
            onClick={() => sessionFilter.onChange('all')}
            className={`text-xs px-2 py-0.5 rounded transition-colors ${
              sessionFilter.mode === 'all'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
            aria-pressed={sessionFilter.mode === 'all'}
          >
            All
          </button>
          <button
            onClick={() => sessionFilter.onChange('mine')}
            className={`text-xs px-2 py-0.5 rounded transition-colors ${
              sessionFilter.mode === 'mine'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
            aria-pressed={sessionFilter.mode === 'mine'}
          >
            Mine
          </button>
          {sharedAccountsAvailable && (
            <button
              onClick={() => sessionFilter.onChange('shared')}
              className={`text-xs px-2 py-0.5 rounded transition-colors ${
                sessionFilter.mode === 'shared'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
              aria-pressed={sessionFilter.mode === 'shared'}
            >
              Shared
            </button>
          )}
          </>)}
          {sessionViewMode && (
            <div className={`flex items-center gap-1 ${sessionFilter ? 'ml-auto' : ''}`}>
              {VIEW_MODE_OPTIONS.map(({ mode, label }) => (
                <button
                  key={mode}
                  onClick={() => sessionViewMode.onChange(mode)}
                  className={`text-xs px-2 py-0.5 rounded transition-colors ${
                    sessionViewMode.mode === mode
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                  aria-pressed={sessionViewMode.mode === mode}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Session and task list */}
      <div className="flex-1 overflow-y-auto" aria-label="Sessions">
        {/* Worktree deletion tasks (displayed at the top) */}
        {worktreeDeletionTasks.map((task) => (
          <WorktreeDeletionTaskItem
            key={`deletion-${task.id}`}
            task={task}
            collapsed={collapsed}
            isActive={task.id === currentDeletionTaskId}
            onClick={() => handleDeletionTaskClick(task)}
          />
        ))}
        {/* Worktree creation tasks (displayed above sessions) */}
        {creationTasks.map((task) => (
          <WorktreeCreationTaskItem
            key={task.id}
            task={task}
            collapsed={collapsed}
            isActive={task.id === currentCreationTaskId || (task.status === 'completed' && task.sessionId === currentSessionId)}
            onClick={() => handleCreationTaskClick(task)}
          />
        ))}
        {/* Separator when both tasks and sessions exist */}
        {(creationTasks.length > 0 || worktreeDeletionTasks.length > 0) && sessions.length > 0 && !collapsed && (
          <div className="border-t border-slate-700 my-1" />
        )}
        {/* Active sessions */}
        {sessions.length === 0 && creationTasks.length === 0 && worktreeDeletionTasks.length === 0 ? (
          !collapsed && (
            <div className="p-3 text-gray-500 text-sm">No active sessions</div>
          )
        ) : !collapsed && isTreeView ? (
          // Tree view replaces repository grouping: a child may live in a
          // different repository than its parent, so grouping would split trees.
          // The collapsed icon column has no room for indent and stays flat.
          <div role="list">{renderTreeNodes(sessionTree, 0)}</div>
        ) : collapsed || sessionGroups.length <= 1 ? (
          // R5: collapsed sidebar always renders a flat icon list.
          // R6: a single group (counting the quick group) degrades to a flat
          // list with no header, keeping single-repository sidebars
          // byte-identical to the pre-grouping render.
          sessions.map(({ session, activityState }) => (
            <SessionItem
              key={session.id}
              sessionWithActivity={{ session, activityState }}
              collapsed={collapsed}
              isActive={session.id === currentSessionId}
              onClick={() => handleSessionClick(session.id)}
              orchestratorSessionIds={orchestratorSessionIdsFor(session)}
            />
          ))
        ) : (
          sessionGroups.map((group) => {
            const groupCollapsed = isGroupCollapsed(group.key);
            const controlsId = `session-group-${group.key}-list`;
            // M5: only compute/show the aggregate indicator while collapsed
            // — expanded groups already show each session's own indicator.
            const aggregateState = groupCollapsed
              ? getGroupAggregateActivityState(group.sessions)
              : null;

            return (
              <div key={group.key}>
                <button
                  onClick={() => toggleGroup(group.key)}
                  aria-expanded={!groupCollapsed}
                  aria-controls={controlsId}
                  className="w-full px-3 py-2 flex items-center justify-between text-gray-500 hover:text-gray-400 transition-colors"
                >
                  <span className="flex items-center gap-1.5 min-w-0 text-xs font-medium uppercase tracking-wider">
                    <span className="truncate">{group.label}</span>
                    {aggregateState && (
                      <ActivityIndicator
                        state={aggregateState}
                        className="shrink-0"
                      />
                    )}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-xs bg-slate-800 text-gray-500 px-1.5 py-0.5 rounded">
                      {group.sessions.length}
                    </span>
                    <ChevronDownIcon
                      className={`w-3.5 h-3.5 transition-transform ${groupCollapsed ? '-rotate-90' : ''}`}
                    />
                  </div>
                </button>
                <div id={controlsId}>
                  {!groupCollapsed &&
                    group.sessions.map(({ session, activityState }) => (
                      <SessionItem
                        key={session.id}
                        sessionWithActivity={{ session, activityState }}
                        collapsed={collapsed}
                        isActive={session.id === currentSessionId}
                        onClick={() => handleSessionClick(session.id)}
                        orchestratorSessionIds={orchestratorSessionIdsFor(session)}
                      />
                    ))}
                </div>
              </div>
            );
          })
        )}
        {/* Paused sessions section */}
        {pausedSessions.length > 0 && (
          <>
            {!collapsed && <div className="border-t border-slate-700 my-1" />}
            {collapsed ? (
              <div className="flex justify-center p-2" title={`${pausedSessions.length} paused`}>
                <span className="relative inline-flex items-center justify-center w-5 h-5">
                  <span className="inline-block w-2 h-2 rounded-full bg-gray-600" />
                  <span className="absolute -top-0.5 -right-0.5 text-[9px] text-gray-500 font-medium">
                    {pausedSessions.length}
                  </span>
                </span>
              </div>
            ) : (
              <>
                <button
                  onClick={() => setPausedExpanded((prev) => !prev)}
                  aria-expanded={pausedExpanded}
                  aria-controls="paused-sessions-list"
                  className="w-full px-3 py-2 flex items-center justify-between text-gray-500 hover:text-gray-400 transition-colors"
                >
                  <span className="text-xs font-medium uppercase tracking-wider">Paused</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs bg-slate-800 text-gray-500 px-1.5 py-0.5 rounded">
                      {pausedSessions.length}
                    </span>
                    <ChevronDownIcon
                      className={`w-3.5 h-3.5 transition-transform ${pausedExpanded ? '' : '-rotate-90'}`}
                    />
                  </div>
                </button>
                <div id="paused-sessions-list">
                  {pausedExpanded &&
                    [...pausedSessions]
                      .sort((a, b) => (b.pausedAt ?? '').localeCompare(a.pausedAt ?? '') || a.id.localeCompare(b.id))
                      .map((session) => (
                        <PausedSessionItem
                          key={session.id}
                          session={session}
                          collapsed={collapsed}
                          onClick={() => handlePausedSessionClick(session.id)}
                          onEnd={() => setEndingPausedSession(session)}
                        />
                      ))}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* One dialog for the selected paused session, rendered once rather than inside each row */}
      {endingPausedSession && (
        <EndSessionDialog
          open
          onOpenChange={(open) => !open && setEndingPausedSession(null)}
          sessionId={endingPausedSession.id}
          sessionTitle={endingPausedSession.title}
          session={endingPausedSession}
        />
      )}

      <ErrorDialog {...errorDialogProps} />

      {/* Resize handle - only shown when expanded */}
      {!collapsed && !hideResizeHandle && (
        <div
          aria-hidden="true"
          className="absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-blue-500/50 transition-colors"
          onMouseDown={handleResizeMouseDown}
          title="Drag to resize"
        />
      )}
    </aside>
  );
}
