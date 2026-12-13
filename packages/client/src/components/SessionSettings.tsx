import { useState } from 'react';
import { SessionSettingsMenu, type MenuAction } from './sessions/SessionSettingsMenu';
import { EditSessionDialog } from './sessions/EditSessionDialog';
import { RestartSessionDialog } from './sessions/RestartSessionDialog';
import { DeleteWorktreeDialog } from './sessions/DeleteWorktreeDialog';
import { PauseSessionDialog } from './sessions/PauseSessionDialog';
import { EndSessionDialog } from './sessions/EndSessionDialog';
import { InitialPromptDialog } from './sessions/InitialPromptDialog';
import { TerminalAgentModelDialog } from './sessions/TerminalAgentModelDialog';
import { findRestartTargetWorker, useModelMenuWorker } from './sessions/restart-target';
import { hasAgentWorker, type ConvertToSharedRequest } from './sessions/convertToShared';
import { useConvertToSharedEligibility } from './sessions/hooks/useConvertToSharedEligibility';
import type { AgentSelection } from './AgentSelector';
import type { Session, AgentActivityState } from '@agent-console/shared';

/**
 * The Restart target's selection for RestartSessionDialog. `undefined` while
 * `session` hasn't loaded yet -- RestartSessionDialog treats that the same way
 * it always has (don't disable / assume terminal-like defaults while unknown).
 */
function derivePrimarySelection(session: Session | undefined): AgentSelection | undefined {
  const worker = session && findRestartTargetWorker(session.workers);
  if (!worker) return undefined;
  return worker.type === 'agent'
    ? { kind: 'terminal', agentId: worker.agentId }
    : { kind: 'embedded', embeddedAgentId: worker.embeddedAgentId };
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
  const { canConvert: showConvertToShared, sharedAccountUsername } = useConvertToSharedEligibility(
    session,
    repositoryId,
  );
  const modelWorker = useModelMenuWorker(session?.workers ?? []);
  const [modelDialogWorkerId, setModelDialogWorkerId] = useState<string>();

  // The Model dialog belongs to the worker it was opened for. Closing it during
  // render (not only hiding it) keeps it from ever saving to another worker, or
  // reappearing later by itself.
  if (activeDialog === 'model' && modelWorker?.id !== modelDialogWorkerId) {
    setActiveDialog(null);
  }

  const handleMenuAction = (action: MenuAction) => {
    if (action === 'convert-to-shared') {
      onRequestConvertToShared?.({
        sharedAccountUsername,
        sessionTitle: currentTitle,
        hasAgentWorker: !!session && hasAgentWorker(session),
      });
      return;
    }
    if (action === 'model') setModelDialogWorkerId(modelWorker?.id);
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
        showModel={modelWorker !== undefined}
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

      <TerminalAgentModelDialog
        open={activeDialog === 'model'}
        onOpenChange={(open) => !open && closeDialog()}
        sessionId={sessionId}
        worker={modelWorker}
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
