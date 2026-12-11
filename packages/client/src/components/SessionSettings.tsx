import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SessionSettingsMenu, type MenuAction } from './sessions/SessionSettingsMenu';
import { EditSessionDialog } from './sessions/EditSessionDialog';
import { RestartSessionDialog } from './sessions/RestartSessionDialog';
import { DeleteWorktreeDialog } from './sessions/DeleteWorktreeDialog';
import { PauseSessionDialog } from './sessions/PauseSessionDialog';
import { EndSessionDialog } from './sessions/EndSessionDialog';
import { InitialPromptDialog } from './sessions/InitialPromptDialog';
import { canConvertToShared, type ConvertToSharedRequest } from './sessions/convertToShared';
import { fetchRepositories } from '../lib/api';
import { useAuth } from '../lib/auth';
import { repositoryKeys } from '../lib/query-keys';
import type { AgentSelection } from './AgentSelector';
import type { Session, AgentActivityState } from '@agent-console/shared';

/**
 * Derive the primary-worker selection for RestartSessionDialog: the first
 * worker of type 'agent' or 'embedded-agent' in the session. `undefined`
 * while `session` hasn't loaded yet -- RestartSessionDialog treats that the
 * same way it always has (don't disable / assume terminal-like defaults
 * while unknown).
 */
function derivePrimarySelection(session: Session | undefined): AgentSelection | undefined {
  if (!session) return undefined;
  for (const worker of session.workers) {
    if (worker.type === 'agent') return { kind: 'terminal', agentId: worker.agentId };
    if (worker.type === 'embedded-agent') return { kind: 'embedded', embeddedAgentId: worker.embeddedAgentId };
  }
  return undefined;
}

interface SessionSettingsProps {
  sessionId: string;
  repositoryId: string;
  currentBranch: string;
  currentTitle?: string;
  initialPrompt?: string;
  worktreePath: string;
  isMainWorktree: boolean;
  session?: Session;
  /** Activity states for workers in this session: { workerId: state } */
  workerActivityStates?: Record<string, AgentActivityState>;
  /** Disables the "Pause" menu entry, e.g. while a stop/pause task is already in flight */
  pauseDisabled?: boolean;
  /**
   * Asks the owner of the page to open the convert-to-shared dialog. The dialog
   * is not rendered here: this component is unmounted while the page shows the
   * paused state, which a conversion passes through.
   */
  onRequestConvertToShared?: (request: ConvertToSharedRequest) => void;
  onBranchChange?: (newBranch: string) => void;
  onTitleChange?: (newTitle: string) => void;
  onSessionRestart?: () => void;
}

type DialogType = MenuAction | null;

export function SessionSettings({
  sessionId,
  repositoryId,
  currentBranch,
  currentTitle,
  initialPrompt,
  worktreePath,
  isMainWorktree,
  session,
  workerActivityStates,
  pauseDisabled,
  onRequestConvertToShared,
  onBranchChange,
  onTitleChange,
  onSessionRestart,
}: SessionSettingsProps) {
  const [activeDialog, setActiveDialog] = useState<DialogType>(null);
  const { currentUser } = useAuth();

  // Only look the repository up when the cheap conditions already hold. The
  // query is the one the sidebar and dashboard share, so it is usually cached.
  const isOwnPersonalWorktreeSession =
    session?.type === 'worktree' && !session.isShared && !!currentUser && session.createdBy === currentUser.id;
  const { data: repositoriesData } = useQuery({
    queryKey: repositoryKeys.all(),
    queryFn: fetchRepositories,
    enabled: isOwnPersonalWorktreeSession,
  });
  const sharedAccountUsername =
    repositoriesData?.repositories.find((r) => r.id === repositoryId)?.sharedAccountUsername ?? null;
  const showConvertToShared = canConvertToShared({
    session,
    currentUserId: currentUser?.id,
    repositorySharedAccountUsername: sharedAccountUsername,
  });

  const handleMenuAction = (action: MenuAction) => {
    if (action === 'convert-to-shared') {
      onRequestConvertToShared?.({ sharedAccountUsername, sessionTitle: currentTitle });
      return;
    }
    setActiveDialog(action);
  };

  const closeDialog = () => {
    setActiveDialog(null);
  };

  return (
    <>
      <SessionSettingsMenu
        sessionId={sessionId}
        worktreePath={worktreePath}
        initialPrompt={initialPrompt}
        isMainWorktree={isMainWorktree}
        pauseDisabled={pauseDisabled}
        showConvertToShared={showConvertToShared}
        onMenuAction={handleMenuAction}
      />

      <EditSessionDialog
        open={activeDialog === 'edit'}
        onOpenChange={(open) => !open && closeDialog()}
        sessionId={sessionId}
        currentTitle={currentTitle}
        onTitleChange={onTitleChange}
      />

      <RestartSessionDialog
        open={activeDialog === 'restart'}
        onOpenChange={(open) => !open && closeDialog()}
        sessionId={sessionId}
        currentSelection={derivePrimarySelection(session)}
        currentBranch={currentBranch}
        isWorktreeSession={true}
        onBranchChange={onBranchChange}
        onSessionRestart={onSessionRestart}
      />

      <DeleteWorktreeDialog
        open={activeDialog === 'delete-worktree'}
        onOpenChange={(open) => !open && closeDialog()}
        repositoryId={repositoryId}
        worktreePath={worktreePath}
        sessionId={sessionId}
        sessionTitle={currentTitle}
      />

      <PauseSessionDialog
        open={activeDialog === 'pause'}
        onOpenChange={(open) => !open && closeDialog()}
        sessionId={sessionId}
        sessionTitle={currentTitle}
        session={session}
        workerActivityStates={workerActivityStates}
      />

      <EndSessionDialog
        open={activeDialog === 'end-session'}
        onOpenChange={(open) => !open && closeDialog()}
        sessionId={sessionId}
        sessionTitle={currentTitle}
        session={session}
        workerActivityStates={workerActivityStates}
      />

      <InitialPromptDialog
        open={activeDialog === 'view-initial-prompt'}
        onOpenChange={(open) => !open && closeDialog()}
        initialPrompt={initialPrompt}
      />
    </>
  );
}
