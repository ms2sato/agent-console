import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { TerminalAdapter } from '../../components/terminal/TerminalAdapter';
import type { ConnectionStatus } from '../../components/terminal/terminal-contract';
import { GitDiffWorkerView } from '../workers/GitDiffWorkerView';
import { FileViewerWorkerView } from '../workers/FileViewerWorkerView';
import { EmbeddedAgentWorkerView } from '../workers/EmbeddedAgentWorkerView';
import { AddAgentWorkerMenu } from './AddAgentWorkerMenu';
import { SessionSettings } from '../SessionSettings';
import { ConvertToSharedDialog } from './ConvertToSharedDialog';
import { ConversionPrepareBanner } from './ConversionPrepareBanner';
import { useBannerConversion, type BannerConversion } from './hooks/useBannerConversion';
import type { ConvertToSharedRequest } from './convertToShared';
import { QuickSessionSettings } from '../QuickSessionSettings';
import { ErrorDialog, useErrorDialog } from '../ui/error-dialog';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { DiffIcon, FolderIcon, AlertCircleIcon, PanelRightIcon } from '../Icons';
import { getSession, restartAgentWorker, resumeSession, deleteSession, openPath } from '../../lib/api';
import { isSessionOrphanedError } from './resumeErrors';
import { formatPath } from '../../lib/path';
import { useWorkerRouting } from './hooks/useWorkerRouting';
import { useTabManagement } from './hooks/useTabManagement';
import { useSessionPageState, type PageState } from './hooks/useSessionPageState';
import { getActivityStateLabel, getConnectionStatusColor, getConnectionStatusText } from './sessionStatus';
import { getTabDotColor, isCloseableTabType, getWorkerTypeLabel, showsActivityBadge } from './tabAppearance';
import { TabLabel } from './TabLabel';
import { TerminalAgentModelLine } from './TerminalAgentModelLine';
import { getNextTabIndex } from './tabKeyboardNavigation';
import { extractRestartableSession, executeWorkerRestart } from './workerRestart';
import { sendPtyWorkerMessage, escapePtyWorker } from './messagePanelHandlers';
import {
  SESSION_DELETE_REMOVES_HEADING,
  SESSION_DELETE_REMOVES,
  SESSION_DELETE_KEEPS_HEADING,
  SESSION_DELETE_KEEPS,
  SESSION_DELETE_UNRESOLVED_NOTE,
  type AgentDefinition,
  type EmbeddedAgentWorker,
  type Session,
  type Worker,
} from '@agent-console/shared';
import { CreatorBadge } from './CreatorBadge';
import { MessagePanel, type MessagePanelHandle } from './MessagePanel';
import { SessionSidePanels } from './SessionSidePanels';
import { SessionSidePanelsDrawer } from './SessionSidePanelsDrawer';
import { SessionTerminalRunContext, type SessionTerminalRun } from './SessionTerminalRunContext';
import { useAgents } from '../../hooks/useAgents';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useSessionStopTasksContext } from '../../routes/__root';
import { runPauseSession } from './PauseSessionDialog';
import { runStopSession } from './EndSessionDialog';
import { ManagedSessionNotice } from './ManagedSessionNotice';
import { reportIfHookFailed, type SessionStopTask } from '../../hooks/useSessionStopTasks';
import { Spinner } from '../ui/Spinner';
import { logger } from '../../lib/logger';

export { sessionToPageState } from './hooks/useSessionPageState';
export type { PageState } from './hooks/useSessionPageState';

// Get branch name from session (for worktree sessions)
function getBranchName(session: Session): string {
  return session.type === 'worktree' ? session.worktreeId : '(quick)';
}

// Get repository ID from session (for worktree sessions)
function getRepositoryId(session: Session): string {
  return session.type === 'worktree' ? session.repositoryId : '';
}

/**
 * Resolve the `embeddedAgentId` prop passed to `EmbeddedAgentWorkerView` for
 * the active tab's worker -- undefined when the active worker isn't an
 * embedded-agent type. Extracted (mirroring `sessionToPageState`'s export
 * above) so this Compaction wiring -- see
 * docs/design/embedded-agent-worker.md "Compaction" § UI -- is testable
 * without a full SessionPage render.
 */
export function resolveActiveEmbeddedAgentId(
  workers: Worker[],
  activeTabId: string | null,
): string | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.embeddedAgentId : undefined;
}

/**
 * Resolve the `autoCompaction` prop for the active tab's worker -- undefined
 * when the active worker isn't an embedded-agent type. Same extraction
 * rationale as `resolveActiveEmbeddedAgentId` above.
 */
export function resolveActiveEmbeddedAutoCompaction(
  workers: Worker[],
  activeTabId: string | null,
): boolean | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.autoCompaction : undefined;
}

/**
 * Resolve the `contextWindowTokens` prop for the active tab's worker --
 * undefined when the active worker isn't an embedded-agent type. Same
 * extraction rationale as `resolveActiveEmbeddedAgentId` above.
 */
export function resolveActiveEmbeddedContextWindowTokens(
  workers: Worker[],
  activeTabId: string | null,
): number | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.contextWindowTokens : undefined;
}

/**
 * Resolve the `model` prop for the active tab's worker -- undefined when the
 * active worker isn't an embedded-agent type. Same extraction rationale as
 * `resolveActiveEmbeddedAgentId` above. Note `Worker.model` is itself
 * already `string | undefined` (agent-surface.md Phase 3): absent here can
 * mean either "not an embedded-agent worker" or "effective model unknown"
 * -- `EmbeddedAgentWorkerView` treats both identically (disable rather than
 * guess), so this resolver does not need to distinguish them.
 */
export function resolveActiveEmbeddedModel(
  workers: Worker[],
  activeTabId: string | null,
): string | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.model : undefined;
}

/**
 * Resolve the `reasoningEffort` prop for the active tab's worker --
 * undefined when the active worker isn't an embedded-agent type. Same
 * extraction rationale as `resolveActiveEmbeddedAgentId` above.
 */
export function resolveActiveEmbeddedReasoningEffort(
  workers: Worker[],
  activeTabId: string | null,
): string | null | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.reasoningEffort : undefined;
}

/**
 * Resolve the `hasParameterOverride` prop for the active tab's worker --
 * undefined when the active worker isn't an embedded-agent type. Same
 * extraction rationale as `resolveActiveEmbeddedAgentId` above.
 */
export function resolveActiveEmbeddedHasParameterOverride(
  workers: Worker[],
  activeTabId: string | null,
): boolean | undefined {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.hasParameterOverride : undefined;
}

/**
 * Resolve the `mcpServers` prop for the active tab's worker -- undefined
 * when the active worker isn't an embedded-agent type. Same extraction
 * rationale as `resolveActiveEmbeddedAgentId` above (epic #1636 Phase 5
 * PR-3b).
 */
export function resolveActiveEmbeddedMcpServers(
  workers: Worker[],
  activeTabId: string | null,
): EmbeddedAgentWorker['mcpServers'] {
  const activeWorker = workers.find(w => w.id === activeTabId);
  return activeWorker?.type === 'embedded-agent' ? activeWorker.mcpServers : undefined;
}

// Error fallback UI for worker tabs
interface WorkerErrorFallbackProps {
  error: Error;
  workerType: Worker['type'];
  workerName: string;
  onRetry: () => void;
}

function WorkerErrorFallback({ error, workerType, workerName, onRetry }: WorkerErrorFallbackProps) {
  const typeLabel = getWorkerTypeLabel(workerType);

  return (
    <div className="flex flex-col items-center justify-center h-full p-8 text-center bg-slate-900">
      <div className="text-red-400 text-lg font-medium mb-2">
        {typeLabel} Error: {workerName}
      </div>
      <div className="text-gray-500 text-sm mb-4 max-w-md font-mono bg-slate-800 p-3 rounded overflow-auto max-h-32">
        {error.message}
      </div>
      <button onClick={onRetry} className="btn btn-primary text-sm">
        Retry
      </button>
    </div>
  );
}

export interface SessionPageProps {
  sessionId: string;
  workerId?: string;  // Optional - if not provided, will redirect to default worker
}

/**
 * Resolves whether the active tab's terminal agent has `stripScrollbackClear`
 * enabled. Returns false when the active tab isn't a terminal-agent worker
 * (embedded-agent / terminal-shell workers have no `AgentDefinition` entry
 * and never match), or when its agent isn't found in the fetched agents
 * list (e.g. still loading).
 *
 * @internal Exported for testing
 */
/**
 * Resolves the non-modal banner text for an in-flight stop/pause task,
 * shown on SessionPage while a `SessionStopTasksContext` task targets the
 * displayed session. Extracted for testability without a full component
 * render, mirroring `resolveShouldStripScrollback` above.
 *
 * @internal Exported for testing
 */
export function getSessionStopTaskBannerText(task: SessionStopTask): string {
  return task.action === 'pause' ? 'Pausing this session...' : 'Stopping this session...';
}

export function resolveShouldStripScrollback(
  workers: Worker[],
  activeTabId: string | null,
  agents: AgentDefinition[]
): boolean {
  const activeWorker = workers.find((w) => w.id === activeTabId);
  const activeAgentId = activeWorker?.type === 'agent' ? activeWorker.agentId : undefined;
  const activeAgent = activeAgentId ? agents.find((a) => a.id === activeAgentId) : undefined;
  return activeAgent?.stripScrollbackClear ?? false;
}

/**
 * Owns the convert-to-shared dialog and the conversion started from the prepare
 * banner. The page body below is replaced by the paused state while a conversion
 * pauses and resumes the session, which unmounts everything in it; the dialog and
 * the banner's request (and the result each is showing) have to live above that
 * to survive.
 */
export function SessionPage(props: SessionPageProps) {
  const [convertRequest, setConvertRequest] = useState<ConvertToSharedRequest | null>(null);
  const bannerConversion = useBannerConversion(props.sessionId);
  return (
    <>
      <SessionPageBody
        {...props}
        bannerConversion={bannerConversion}
        onRequestConvertToShared={(request) => {
          bannerConversion.dismiss();
          setConvertRequest(request);
        }}
      />
      <ConvertToSharedDialog
        key={props.sessionId}
        open={convertRequest !== null}
        onOpenChange={(open) => {
          if (!open) setConvertRequest(null);
        }}
        sessionId={props.sessionId}
        sessionTitle={convertRequest?.sessionTitle}
        sharedAccountUsername={convertRequest?.sharedAccountUsername ?? null}
        hasAgentWorker={convertRequest?.hasAgentWorker ?? false}
      />
    </>
  );
}

function SessionPageBody({
  sessionId,
  workerId: urlWorkerId,
  bannerConversion,
  onRequestConvertToShared,
}: SessionPageProps & {
  bannerConversion: BannerConversion;
  onRequestConvertToShared: (request: ConvertToSharedRequest) => void;
}) {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [exitInfo, setExitInfo] = useState<{ code: number; signal: string | null } | undefined>();
  const { errorDialogProps, showError } = useErrorDialog();
  const { agents } = useAgents();
  const {
    getTask: getStopTask,
    removeTask: removeStopTask,
    markAsFailed: markStopTaskFailed,
    markAsPending: markStopTaskPending,
    reportHookFailure,
  } = useSessionStopTasksContext();
  const stopTask = getStopTask(sessionId);
  const messagePanelRef = useRef<MessagePanelHandle>(null);
  const tablistRef = useRef<HTMLDivElement>(null);
  // Bumped when a tab leaves rename mode: the input and the label have
  // different widths, so the tab bar's layout is only final after that commit.
  const [tabEditEndCount, setTabEditEndCount] = useState(0);
  const handleTabEditEnd = useCallback(() => setTabEditEndCount(n => n + 1), []);
  const navigate = useNavigate();

  // Re-runs the failed request through the same function the confirm dialog
  // uses, then leaves the page just as the dialog does on success.
  const handleRetryStopTask = async (task: SessionStopTask) => {
    markStopTaskPending(task.sessionId);
    const ok = task.action === 'pause'
      ? await runPauseSession(task.sessionId, markStopTaskFailed, (result) =>
          reportHookFailure({ kind: 'pause', sessionTitle: task.sessionTitle, result })
        )
      : await runStopSession(task.sessionId, markStopTaskFailed);
    if (ok) {
      await navigate({ to: '/' });
    }
  };
  // State for resuming paused session
  const [isResuming, setIsResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  // State for deleting orphaned session
  const [isDeletingOrphan, setIsDeletingOrphan] = useState(false);
  const [orphanDeleteError, setOrphanDeleteError] = useState<string | null>(null);

  const isMobile = useIsMobile();
  // Whether the mobile-only side-panels drawer is open. Deliberately a plain
  // useState, never persisted (unlike useSessionSidePanelsState's own
  // record): a persisted overlay-open flag would reopen the drawer on every
  // navigation to this page, which is not what "open" means for a modal.
  const [sidePanelsDrawerOpen, setSidePanelsDrawerOpen] = useState(false);

  // Reset the drawer's open flag when the viewport crosses back above the
  // mobile breakpoint. SessionPage itself never unmounts on a resize (only
  // the rail vs. drawer swap does), so without this the flag would stay
  // true and the drawer would silently reappear open if the viewport
  // shrinks below 768px again later in the same page visit. Driven by a
  // browser-API subscription (useIsMobile's matchMedia listener) crossing a
  // threshold, which frontend.md's useEffect table permits.
  useEffect(() => {
    if (!isMobile) setSidePanelsDrawerOpen(false);
  }, [isMobile]);

  const { navigateToWorker, navigateToSession } = useWorkerRouting(sessionId);

  // Refs to break circular dependency between useSessionPageState and useTabManagement
  const updateTabsFromSessionRef = useRef<(w: Worker[]) => void>(() => {});
  const sessionActiveTabIdRef = useRef<string | null>(null);

  const { state, setState, workerActivityStates, activityState, setActivityState, lastMessage, resumeKey, retryLoadSession } = useSessionPageState({
    sessionId,
    updateTabsFromSessionRef,
    activeTabIdRef: sessionActiveTabIdRef,
  });

  // Derive branchName and sessionTitle from state
  const branchName = (state.type === 'active' || state.type === 'disconnected' || state.type === 'paused' || state.type === 'orphaned')
    ? getBranchName(state.session) : '';
  const sessionTitle = (state.type === 'active' || state.type === 'disconnected' || state.type === 'paused' || state.type === 'orphaned')
    ? (state.session.title ?? '') : '';

  const activeSession = state.type === 'active' ? state.session : null;

  const {
    tabs,
    activeTabId,
    addTerminalTab,
    addFileViewerTab,
    addAgentTab,
    closeTab,
    handleTabClick,
    updateTabsFromSession,
  } = useTabManagement({
    sessionId,
    activeSession,
    urlWorkerId,
    navigateToWorker,
    navigateToSession,
    showError,
    workerActivityStates,
    setActivityState,
    setExitInfo,
  });

  // Sync refs that break the circular dependency between useSessionPageState and useTabManagement.
  // These refs are only read inside WS callbacks (after render), so the initial no-op is safe.
  sessionActiveTabIdRef.current = activeTabId;
  updateTabsFromSessionRef.current = updateTabsFromSession;

  const handleStatusChange = useCallback((status: ConnectionStatus, info?: { code: number; signal: string | null }) => {
    setConnectionStatus(status);
    setExitInfo(info);
  }, []);

  // Update page title based on state
  useEffect(() => {
    if (state.type !== 'active' && state.type !== 'disconnected') return;

    // Use session title if available, otherwise use branch name
    const displayTitle = sessionTitle || branchName;
    document.title = `${displayTitle} - Agent Console`;

    // Cleanup: restore default title on unmount
    return () => {
      document.title = 'Agent Console';
    };
  }, [state.type, sessionTitle, branchName]);

  // Keep the selected tab visible in the horizontally scrolling tab bar (a
  // selected tab can sit past the right edge on a narrow viewport). The whole
  // tab container is scrolled (label, rename pencil and close button), not just
  // the label button. `nearest` on both axes is a no-op when the tab is already
  // visible, so wide layouts never jump. Also runs when the bar first mounts, so
  // a session opened on a non-first tab starts with it in view.
  // Deps: `activeTabId` (selection moved); `state.type` (a pause/resume remounts
  // the bar scrolled to 0 with the same selection); `tabLabelsKey` (a rename
  // changes tab widths and a browser may reset scrollLeft, leaving the selected
  // tab off-screen). The key is a string, compared by value, so the effect does
  // not re-run on unrelated renders. Scoped to the tablist ref, not a
  // document-wide query; this syncs with a browser layout API.
  // `tabEditEndCount`: a renamed tab is wider as a label than as the edit input,
  // and the new name can arrive while the input is still shown, so the scroll
  // above may have measured the pre-final layout; leaving edit mode re-runs it.
  const tabLabelsKey = tabs.map(t => t.name).join('\0');
  useEffect(() => {
    tablistRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.closest('[data-worker-tab]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, state.type, tabLabelsKey, tabEditEndCount]);

  const handleTabKeyDown = useCallback((e: React.KeyboardEvent) => {
    const currentIndex = activeTabId ? tabs.findIndex(t => t.id === activeTabId) : 0;
    const newIndex = getNextTabIndex(e.key, currentIndex, tabs.length);
    if (newIndex === null) return;

    e.preventDefault();
    const newTabId = tabs[newIndex].id;
    handleTabClick(newTabId);
    document.getElementById(`worker-tab-${newTabId}`)?.focus();
  }, [activeTabId, tabs, handleTabClick]);

  // Resume handler for paused session recovery.
  // Used by the worker error recovery overlay in Terminal when SESSION_PAUSED is received.
  const handleResumeSession = useCallback(async () => {
    if (isResuming) return;
    setIsResuming(true);
    try {
      const { session, resumeCommandResult } = await resumeSession(sessionId);
      reportIfHookFailed(reportHookFailure, 'resume', resumeCommandResult, session.title);
      // State transition handled by session-resumed WS event via handleSessionResumed.
      // Terminal remounts via resumeKey change.
    } catch (error) {
      logger.error('Failed to resume session:', error);
      if (isSessionOrphanedError(error)) {
        showError(
          'Cannot Resume',
          'This session is unrecoverable. Please delete it and create a new one.',
        );
      } else {
        showError('Resume Failed', error instanceof Error ? error.message : 'Failed to resume session');
      }
      setIsResuming(false);
    }
  }, [sessionId, isResuming, showError, reportHookFailure]);

  // Restart handler: works from both active and disconnected states.
  const handleWorkerRestart = useCallback(async (continueConversation: boolean) => {
    const session = extractRestartableSession(state.type, 'session' in state ? state.session : undefined);
    if (!session) return;

    // Capture fallback state before transitioning to 'restarting', so we can
    // restore correctly if the restart is skipped or fails early.
    const fallbackState: PageState = state.type === 'disconnected'
      ? { type: 'disconnected', session }
      : { type: 'active', session };

    setState({ type: 'restarting' });

    const result = await executeWorkerRestart({
      session,
      sessionId,
      continueConversation,
      deps: { restartAgentWorker, getSession },
      updateTabsFromSession,
    });

    switch (result.outcome) {
      case 'skipped':
        setState(fallbackState);
        return;
      case 'no_agent_worker':
        showError(result.errorTitle, result.errorMessage);
        setState(fallbackState);
        return;
      case 'success':
      case 'session_gone':
        setState(result.newState);
        return;
      case 'error':
        logger.error('Failed to restart session:', result.errorMessage);
        showError(result.errorTitle, result.errorMessage);
        setState(result.fallbackState);
        return;
    }
  }, [sessionId, state, updateTabsFromSession, showError]);

  const prepareBanner = 'session' in state ? (
    <ConversionPrepareBanner
      session={state.session}
      workerActivityStates={workerActivityStates}
      conversion={bannerConversion}
    />
  ) : null;

  // Loading state
  if (state.type === 'loading' || state.type === 'restarting') {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="text-gray-400">
          {state.type === 'loading' ? 'Loading...' : 'Restarting session...'}
        </div>
      </div>
    );
  }

  // Server unavailable state
  if (state.type === 'server_unavailable') {
    const handleRetry = () => {
      retryLoadSession();
    };

    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="card text-center max-w-md">
          <h2 className="text-xl font-semibold mb-4">Server Unavailable</h2>
          <p className="text-gray-400 mb-6">
            Cannot connect to the server. Please ensure the server is running.
          </p>
          <div className="flex gap-3 justify-center">
            <button onClick={handleRetry} className="btn btn-primary">
              Retry
            </button>
            <Link to="/" className="btn bg-slate-600 hover:bg-slate-500 no-underline">
              Dashboard
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Not found state
  if (state.type === 'not_found') {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="card text-center max-w-md">
          <h2 className="text-xl font-semibold mb-4">Session Not Found</h2>
          <p className="text-gray-400 mb-6">
            This session no longer exists or has expired.
          </p>
          <Link to="/" className="btn btn-primary no-underline">
            Go to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  // Orphaned state - session data path metadata is invalid; can only be deleted
  if (state.type === 'orphaned') {
    const handleDeleteOrphan = async () => {
      if (isDeletingOrphan) return;
      setIsDeletingOrphan(true);
      setOrphanDeleteError(null);
      try {
        await deleteSession(sessionId);
        // session-deleted WS event will transition state to 'not_found',
        // but navigate away immediately for better UX.
        await navigate({ to: '/' });
      } catch (error) {
        logger.error('Failed to delete orphaned session:', error);
        setOrphanDeleteError(error instanceof Error ? error.message : 'Failed to delete session');
        setIsDeletingOrphan(false);
      }
    };

    return (
      <>
        {prepareBanner}
        <div className="flex-1 min-h-0 overflow-y-auto flex justify-center">
          <div className="card text-center max-w-md my-auto">
            <h2 className="text-xl font-semibold mb-4 text-red-400 flex items-center justify-center gap-2">
              <AlertCircleIcon className="w-5 h-5" />
              Session Unrecoverable
            </h2>
            <p className="text-gray-400 mb-2">
              This session&apos;s data path metadata is invalid and it cannot be used.
              Please delete it and create a new session.
            </p>
            <p className="text-sm text-gray-500 mb-6 font-mono bg-slate-800 p-2 rounded">
              {formatPath(state.session.locationPath)}
            </p>
            <div className="text-left mb-6">
              <p className="text-sm font-semibold text-gray-300 mb-1">{SESSION_DELETE_REMOVES_HEADING}</p>
              <ul className="text-sm text-gray-400 list-disc list-inside mb-3">
                {SESSION_DELETE_REMOVES.map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
              <p className="text-sm font-semibold text-gray-300 mb-1">{SESSION_DELETE_KEEPS_HEADING}</p>
              <ul className="text-sm text-gray-400 list-disc list-inside mb-3">
                {SESSION_DELETE_KEEPS.map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
              <p className="text-xs text-gray-500">{SESSION_DELETE_UNRESOLVED_NOTE}</p>
            </div>
            {orphanDeleteError && (
              <p className="text-xs text-red-400 bg-red-950/50 p-2 rounded mb-4">
                {orphanDeleteError}
              </p>
            )}
            <ManagedSessionNotice managedByConfig={state.session.managedByConfig} />
            <div className="flex gap-3 justify-center">
              <button
                onClick={handleDeleteOrphan}
                disabled={isDeletingOrphan}
                className="btn btn-danger"
              >
                {isDeletingOrphan ? 'Deleting...' : 'Delete Session'}
              </button>
              <Link to="/" className="btn bg-slate-600 hover:bg-slate-500 no-underline">
                Dashboard
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  // Paused state - session was paused (by this or another client)
  if (state.type === 'paused') {
    const handleResume = async () => {
      setIsResuming(true);
      setResumeError(null);
      try {
        const { session, resumeCommandResult } = await resumeSession(sessionId);
        reportIfHookFailed(reportHookFailure, 'resume', resumeCommandResult, session.title);
        // State transition handled by session-resumed WS event via handleSessionResumed.
      } catch (error) {
        if (isSessionOrphanedError(error)) {
          setResumeError('This session is unrecoverable. Please delete it and create a new one.');
        } else {
          setResumeError(error instanceof Error ? error.message : 'Failed to resume session');
        }
        setIsResuming(false);
      }
    };

    return (
      <>
        {prepareBanner}
        <div className="flex-1 flex items-center justify-center">
          <div className="card text-center max-w-md">
            <h2 className="text-xl font-semibold mb-4 text-yellow-400">Session Paused</h2>
            <p className="text-gray-400 mb-2">
              This session has been paused. Session data is preserved.
            </p>
            <p className="text-sm text-gray-500 mb-6 font-mono bg-slate-800 p-2 rounded">
              {formatPath(state.session.locationPath)}
            </p>
            {resumeError && (
              <p className="text-xs text-red-400 bg-red-950/50 p-2 rounded mb-4">
                {resumeError}
              </p>
            )}
            <div className="flex gap-3 justify-center">
              <button
                onClick={handleResume}
                disabled={isResuming}
                className="btn btn-primary"
              >
                {isResuming ? 'Resuming...' : 'Resume Session'}
              </button>
              <Link to="/" className="btn bg-slate-600 hover:bg-slate-500 no-underline">
                Dashboard
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  // Disconnected state - show reconnection UI
  if (state.type === 'disconnected') {
    return (
      <>
        {prepareBanner}
        <div className="flex-1 flex items-center justify-center">
          <div className="card text-center max-w-lg">
            <h2 className="text-xl font-semibold mb-4">Session Disconnected</h2>
            <p className="text-gray-400 mb-2">
              The session has been disconnected (server may have restarted).
            </p>
            <p className="text-sm text-gray-500 mb-6 font-mono bg-slate-800 p-2 rounded">
              {formatPath(state.session.locationPath)}
            </p>
            <div className="flex gap-3 justify-center">
              <button
                onClick={() => handleWorkerRestart(true)}
                className="btn btn-primary"
              >
                Continue (-c)
              </button>
              <button
                onClick={() => handleWorkerRestart(false)}
                className="btn bg-slate-600 hover:bg-slate-500"
              >
                New Session
              </button>
              <Link to="/" className="btn btn-danger no-underline">
                Dashboard
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  // Active state - show terminal with status bar at bottom
  const session = state.session;
  const repositoryId = getRepositoryId(session);

  const activeTab = tabs.find(t => t.id === activeTabId);
  const activeWorker = session.workers.find(w => w.id === activeTabId);

  const shouldStripScrollback = resolveShouldStripScrollback(session.workers, activeTabId, agents);
  // Compaction: resolved so EmbeddedAgentWorkerView can look up the
  // definition's compaction threshold and engine type -- see
  // docs/design/embedded-agent-worker.md "Compaction" § UI.
  // `contextWindowTokens` itself now arrives via the worker's own wire field
  // (see `resolveActiveEmbeddedContextWindowTokens` below), not this lookup
  // -- see #1556.
  const activeEmbeddedAgentId = resolveActiveEmbeddedAgentId(session.workers, activeTabId);
  // Compaction: the toggle's SERVER value for the active worker. Read from
  // `session.workers` on every render rather than held locally, so a
  // session-updated broadcast (the server's echo of a PATCH, or another
  // client's change) is what moves the control.
  const activeEmbeddedAutoCompaction = resolveActiveEmbeddedAutoCompaction(
    session.workers,
    activeTabId,
  );
  // Compaction: the usage gauge's denominator, server-composed via
  // `resolveEffectiveContextWindow` and delivered on the worker's own wire
  // field -- not looked up from the embedded-agent definition registry. See
  // `resolveActiveEmbeddedContextWindowTokens`'s doc comment and #1556.
  const activeEmbeddedContextWindowTokens = resolveActiveEmbeddedContextWindowTokens(
    session.workers,
    activeTabId,
  );
  // Phase 3 (agent-surface.md): the mid-run model/effort override control's
  // effective values, resolved the same way as the compaction fields above
  // -- read from `session.workers` on every render, never held locally.
  const activeEmbeddedModel = resolveActiveEmbeddedModel(session.workers, activeTabId);
  const activeEmbeddedReasoningEffort = resolveActiveEmbeddedReasoningEffort(
    session.workers,
    activeTabId,
  );
  const activeEmbeddedHasParameterOverride = resolveActiveEmbeddedHasParameterOverride(
    session.workers,
    activeTabId,
  );
  // epic #1636 Phase 5 PR-3b: the MCP servers disclosure's server-broadcast
  // rows, resolved the same way as the override fields above -- read from
  // `session.workers` on every render, never held locally.
  const activeEmbeddedMcpServers = resolveActiveEmbeddedMcpServers(session.workers, activeTabId);
  const statusWorkerType = activeTab?.workerType ?? 'agent';
  const statusColor = getConnectionStatusColor(connectionStatus, activityState, statusWorkerType);
  const statusText = getConnectionStatusText(connectionStatus, activityState, exitInfo ?? null, statusWorkerType);

  const primaryAgentTabId = tabs.find(t => t.workerType === 'agent')?.id;

  const tabButtons = tabs.map(tab => {
    const closeable = isCloseableTabType(tab.workerType, tab.id === primaryAgentTabId);
    return (
      <div
        key={tab.id}
        data-worker-tab=""
        className={`group flex items-center shrink-0 whitespace-nowrap border-r border-slate-600 hover:bg-slate-700 ${
          tab.id === activeTabId
            ? 'bg-slate-700 text-white'
            : 'text-gray-400'
        }`}
      >
        <TabLabel
          sessionId={sessionId}
          workerId={tab.id}
          name={tab.name}
          active={tab.id === activeTabId}
          buttonClassName={`py-2 text-sm flex items-center shrink-0 whitespace-nowrap gap-2 pl-4 ${closeable ? 'pr-1' : 'pr-4'}`}
          onSelect={() => handleTabClick(tab.id)}
          onError={(message) => showError('Rename Failed', message)}
          onEditEnd={handleTabEditEnd}
        >
          {tab.workerType === 'git-diff' ? (
            <DiffIcon className="w-3.5 h-3.5 text-violet-400" />
          ) : tab.workerType === 'file-viewer' ? (
            <FolderIcon className="w-3.5 h-3.5 text-green-400" />
          ) : (
            <span className={`inline-block w-2 h-2 rounded-full ${getTabDotColor(tab.workerType)}`} aria-hidden="true" />
          )}
        </TabLabel>
        {closeable && (
          <button
            type="button"
            aria-label="Close tab"
            tabIndex={tab.id === activeTabId ? 0 : -1}
            onClick={() => closeTab(tab.id)}
            className="pl-1 pr-3 py-2 text-gray-500 hover:text-white cursor-pointer bg-transparent border-none text-sm leading-none"
          >
            x
          </button>
        )}
      </div>
    );
  });

  // Render only the active tab (conditional rendering)
  // Using key={activeTab.id} ensures Terminal remounts on tab switch
  const activeTabContent = activeTab ? (
    <div
      key={`${activeTab.id}-${resumeKey}`}
      role="tabpanel"
      id={`worker-tabpanel-${activeTab.id}`}
      aria-labelledby={`worker-tab-${activeTab.id}`}
      tabIndex={0}
      className="absolute inset-0 flex flex-col"
    >
      <ErrorBoundary
        fallback={(error, resetError) => (
          <WorkerErrorFallback
            error={error}
            workerType={activeTab.workerType}
            workerName={activeTab.name}
            onRetry={resetError}
          />
        )}
      >
        {activeTab.workerType === 'embedded-agent' ? (
          <EmbeddedAgentWorkerView
            sessionId={sessionId}
            workerId={activeTab.id}
            embeddedAgentId={activeEmbeddedAgentId}
            autoCompaction={activeEmbeddedAutoCompaction}
            contextWindowTokens={activeEmbeddedContextWindowTokens}
            model={activeEmbeddedModel}
            reasoningEffort={activeEmbeddedReasoningEffort}
            hasParameterOverride={activeEmbeddedHasParameterOverride}
            mcpServers={activeEmbeddedMcpServers}
            onStatusChange={handleStatusChange}
          />
        ) : activeTab.workerType === 'git-diff' ? (
          <GitDiffWorkerView
            sessionId={sessionId}
            workerId={activeTab.id}
          />
        ) : activeTab.workerType === 'file-viewer' ? (
          <FileViewerWorkerView
            sessionId={sessionId}
            workerId={activeTab.id}
          />
        ) : (
          <TerminalAdapter
            sessionId={sessionId}
            workerId={activeTab.id}
            onStatusChange={handleStatusChange}
            onActivityChange={activeTab.workerType === 'agent' ? setActivityState : undefined}
            onRequestRestart={activeTab.workerType === 'agent' ? handleWorkerRestart : undefined}
            onResumeSession={handleResumeSession}
            onFilesReceived={(files) => messagePanelRef.current?.addFiles(files)}
            hideStatusBar
            stripScrollbackClear={shouldStripScrollback}
            resolveRepoFullName={session.type === 'worktree'}
          />
        )}
      </ErrorBoundary>
    </div>
  ) : null;

  // Read from `session.workers` on every render, never held locally.
  const terminalRun: SessionTerminalRun = {
    terminalWorkers: session.workers
      .filter((w) => w.type === 'terminal')
      .map((w) => ({ id: w.id, name: w.name })),
    activateWorker: handleTabClick,
    createTerminalWorker: addTerminalTab,
  };

  return (
    <SessionTerminalRunContext.Provider value={terminalRun}>
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {prepareBanner}
      {/* Non-modal Stop/Pause task banner (scoped to this session) */}
      {stopTask && stopTask.status === 'failed' && (
        <div role="alert" className="bg-red-950/50 border-b border-red-900 px-3 py-1.5 flex items-center justify-between gap-2 shrink-0 text-xs text-red-400">
          <span>{stopTask.error}</span>
          <div className="flex gap-2 shrink-0">
            <button
              onClick={() => handleRetryStopTask(stopTask)}
              className="btn text-xs bg-slate-700 hover:bg-slate-600"
            >
              Retry
            </button>
            <button
              onClick={() => removeStopTask(stopTask.sessionId)}
              className="btn text-xs bg-slate-700 hover:bg-slate-600"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {stopTask && stopTask.status === 'pending' && (
        <div className="bg-yellow-950/50 border-b border-yellow-900 px-3 py-1.5 flex items-center gap-2 shrink-0 text-xs text-yellow-400">
          <Spinner size="sm" />
          {getSessionStopTaskBannerText(stopTask)}
        </div>
      )}
      {/* Tab bar with worker tabs */}
      <div className="bg-slate-800 border-b border-slate-600 flex items-center shrink-0">
        {/* Worker tabs */}
        <div ref={tablistRef} role="tablist" aria-label="Worker tabs" className="flex items-center overflow-x-auto scrollbar-hide" onKeyDown={handleTabKeyDown}>
          {tabButtons}
        </div>
        <AddAgentWorkerMenu
          onSelect={addAgentTab}
          onSelectShell={addTerminalTab}
          onSelectFileViewer={addFileViewerTab}
        />

        {/* Spacer */}
        <div className="flex-1" />

        {/* Mobile-only trigger for the side-panels drawer. JS-gated by
            useIsMobile rather than `md:hidden` for the same reason as
            routes/__root.tsx's NotificationBell gate: the rail and the
            drawer must never be mounted at the same time -- each
            useSessionSidePanelsState() instance holds its own useState,
            and two live instances would drift out of sync with each other. */}
        {isMobile && (
          <button
            type="button"
            onClick={() => setSidePanelsDrawerOpen(true)}
            aria-label="Open session panels"
            aria-expanded={sidePanelsDrawerOpen}
            className="p-2 text-gray-400 hover:text-white min-w-[44px] min-h-[44px] flex items-center justify-center bg-transparent border-none cursor-pointer"
          >
            <PanelRightIcon className="w-5 h-5" />
          </button>
        )}

        {/* Settings button */}
        <div className="px-2">
          {session.type === 'worktree' ? (
            <SessionSettings
              sessionId={sessionId}
              repositoryId={repositoryId}
              currentBranch={branchName}
              currentTitle={sessionTitle}
              initialPrompt={session.initialPrompt}
              worktreePath={session.locationPath}
              isMainWorktree={session.isMainWorktree}
              session={session}
              workerActivityStates={workerActivityStates}
              pauseDisabled={Boolean(stopTask)}
              onRequestConvertToShared={onRequestConvertToShared}
            />
          ) : (
            <QuickSessionSettings
              sessionId={sessionId}
              sessionTitle={session.title}
              initialPrompt={session.initialPrompt}
              session={session}
              workerActivityStates={workerActivityStates}
              stopDisabled={Boolean(stopTask)}
            />
          )}
        </div>
      </div>

      {/* Worker panel + Memo sidebar */}
      <div className="flex-1 min-h-0 flex flex-row overflow-hidden">
        {/* Worker content */}
        <div className="flex-1 min-w-0 relative">
          {activeTabContent}
        </div>
        {/* Session side panels: memo / artifacts / bookmarks. Exactly one
            useSessionSidePanelsState instance exists at a time -- rail on
            desktop, drawer on mobile -- both reading/writing the same
            storage key. Crossing the 767px boundary unmounts one and mounts
            the other; the drawer's own effect cleanup releases the body
            scroll lock on unmount, and the open flag it was given is simply
            dropped by the reset effect above. */}
        {!isMobile && <SessionSidePanels sessionId={sessionId} />}
      </div>
      {isMobile && (
        <SessionSidePanelsDrawer
          sessionId={sessionId}
          open={sidePanelsDrawerOpen}
          onClose={() => setSidePanelsDrawerOpen(false)}
        />
      )}

      {/* Message panel - only shown for agent workers */}
      {activeTab?.workerType === 'agent' && activeTabId && (
        <MessagePanel
          ref={messagePanelRef}
          sessionId={sessionId}
          targetWorkerId={activeTabId}
          newMessage={lastMessage}
          onError={showError}
          onSend={(content, files) => sendPtyWorkerMessage(sessionId, activeTabId, content, files)}
          onEscape={() => escapePtyWorker(sessionId, activeTabId)}
        />
      )}

      {/* Status bar at bottom */}
      <div className="bg-slate-800 border-t border-slate-700 px-3 py-1.5 flex flex-wrap items-center gap-2 md:gap-4 shrink-0">
        <span className="text-green-400 font-medium text-sm">{branchName}</span>
        <CreatorBadge createdBy={session.createdBy} createdByUsername={session.createdByUsername} />
        <span
          onClick={() => {
            openPath(session.locationPath);
          }}
          className="text-gray-500 text-xs font-mono truncate flex-1 text-left hover:text-blue-400 hover:underline cursor-pointer select-all"
          title={`Open ${session.locationPath} in Finder`}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              openPath(session.locationPath);
            }
          }}
        >
          {formatPath(session.locationPath)}
        </span>
        {activeWorker?.type === 'agent' && <TerminalAgentModelLine worker={activeWorker} />}
        {/* Activity state indicator (agent and embedded-agent tabs) */}
        {activeTab && showsActivityBadge(activeTab.workerType) && activityState !== 'unknown' && (
          <span className={`text-xs px-2 py-0.5 rounded font-medium ${
            activityState === 'asking' ? 'bg-yellow-500/20 text-yellow-400' :
            activityState === 'active' ? 'bg-blue-500/20 text-blue-400' :
            'bg-gray-500/20 text-gray-400'
          }`}>
            {getActivityStateLabel(activityState)}
          </span>
        )}
        <span className="flex items-center gap-2 text-gray-400 text-xs shrink-0">
          {statusText}
          <span className={`inline-block w-2 h-2 rounded-full ${statusColor}`} aria-hidden="true" />
        </span>
      </div>
      <ErrorDialog {...errorDialogProps} />
    </div>
    </SessionTerminalRunContext.Provider>
  );
}
