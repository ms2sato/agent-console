import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  SettingsIcon,
  EditIcon,
  RefreshIcon,
  FolderIcon,
  CopyIcon,
  TrashIcon,
  StopIcon,
  PauseIcon,
  DocumentIcon,
  ExternalLinkIcon,
  VSCodeIcon,
  UserCircleIcon,
} from '../Icons';
import { Spinner } from '../ui/Spinner';
import { openPath, openInVSCode, fetchSessionPrLink } from '../../lib/api';
import { sessionKeys } from '../../lib/query-keys';
import { hasVSCode } from '../../lib/capabilities';
import { logger } from '../../lib/logger';
import { copyToClipboard } from '../../lib/clipboard';

export type MenuAction = 'edit' | 'restart' | 'model' | 'delete-worktree' | 'pause' | 'convert-to-shared' | 'end-session' | 'view-initial-prompt';

export interface SessionSettingsMenuProps {
  sessionId: string;
  worktreePath: string;
  initialPrompt?: string;
  isMainWorktree: boolean;
  /** Disables the "Pause" menu entry, e.g. while a stop/pause task is already in flight */
  pauseDisabled?: boolean;
  /** Offers "Convert to shared session..."; the caller decides eligibility. */
  showConvertToShared?: boolean;
  /** Offers "Model..."; the caller decides eligibility. */
  showModel?: boolean;
  onMenuAction: (action: MenuAction) => void;
}

export function SessionSettingsMenu({
  sessionId,
  worktreePath,
  initialPrompt,
  isMainWorktree,
  pauseDisabled = false,
  showConvertToShared = false,
  showModel = false,
  onMenuAction,
}: SessionSettingsMenuProps) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);

  // Fetch PR link when menu opens
  const { data: prLinkData, isLoading: isPrLinkLoading } = useQuery({
    queryKey: sessionKeys.prLink(sessionId),
    queryFn: () => fetchSessionPrLink(sessionId),
    enabled: isMenuOpen,
    staleTime: 30000, // Cache for 30 seconds
  });

  // Close menu on escape key or clicking outside
  useEffect(() => {
    if (!isMenuOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMenuOpen(false);
      }
    };

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('[data-settings-menu]')) {
        setIsMenuOpen(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    const timeout = setTimeout(() => {
      document.addEventListener('mousedown', handleClickOutside);
    }, 0);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      clearTimeout(timeout);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isMenuOpen]);

  const handleOpenInFinder = async () => {
    setIsMenuOpen(false);
    try {
      await openPath(worktreePath);
    } catch (err) {
      logger.error('Failed to open path:', err);
    }
  };

  const handleOpenInVSCode = async () => {
    setIsMenuOpen(false);
    try {
      await openInVSCode(worktreePath);
    } catch (err) {
      logger.error('Failed to open in VS Code:', err);
    }
  };

  const handleCopyPath = async () => {
    try {
      await copyToClipboard(worktreePath);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch (err) {
      logger.error('Failed to copy path:', err);
    }
    setIsMenuOpen(false);
  };

  const handleMenuAction = (action: MenuAction) => {
    setIsMenuOpen(false);
    onMenuAction(action);
  };

  const handleViewPullRequest = () => {
    if (prLinkData?.prUrl) {
      window.open(prLinkData.prUrl, '_blank', 'noopener,noreferrer');
      setIsMenuOpen(false);
    }
  };

  return (
    <div className="relative" data-settings-menu>
      {/* Settings button */}
      <button
        onClick={() => setIsMenuOpen(!isMenuOpen)}
        className="text-gray-400 hover:text-white p-1.5 hover:bg-slate-700 rounded"
        aria-label="Session settings"
        title="Session settings"
      >
        <SettingsIcon />
      </button>

      {/* Dropdown menu */}
      {isMenuOpen && (
        <div className="absolute right-0 top-full mt-1 w-48 bg-slate-800 border border-slate-700 rounded-lg shadow-xl z-50">
          <div className="py-1">
            <button
              onClick={() => handleMenuAction('edit')}
              className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
            >
              <EditIcon />
              Edit Session
            </button>
            {initialPrompt && (
              <button
                onClick={() => handleMenuAction('view-initial-prompt')}
                className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
              >
                <DocumentIcon />
                View Initial Prompt
              </button>
            )}
            <button
              onClick={handleViewPullRequest}
              disabled={isPrLinkLoading || !prLinkData?.prUrl}
              className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-gray-300"
            >
              {isPrLinkLoading ? <Spinner size="sm" /> : <ExternalLinkIcon />}
              View Pull Request
            </button>
            <button
              onClick={() => handleMenuAction('restart')}
              className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
            >
              <RefreshIcon />
              Restart Session
            </button>
            {showModel && (
              <button
                onClick={() => handleMenuAction('model')}
                className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
              >
                <SettingsIcon />
                Model...
              </button>
            )}
            <div className="border-t border-slate-700 my-1" />
            <button
              onClick={handleOpenInFinder}
              className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
            >
              <FolderIcon />
              Open in Finder
            </button>
            {hasVSCode() && (
              <button
                onClick={handleOpenInVSCode}
                className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
              >
                <VSCodeIcon />
                Open in VS Code
              </button>
            )}
            <button
              onClick={handleCopyPath}
              className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
            >
              <CopyIcon />
              {copySuccess ? 'Copied!' : 'Copy Path'}
            </button>
            <div className="border-t border-slate-700 my-1" />
            <button
              onClick={() => handleMenuAction('pause')}
              disabled={pauseDisabled}
              className="w-full px-4 py-2 text-left text-sm text-yellow-400 hover:bg-slate-700 hover:text-yellow-300 flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-yellow-400"
            >
              <PauseIcon />
              Pause
            </button>
            {showConvertToShared && (
              <button
                onClick={() => handleMenuAction('convert-to-shared')}
                className="w-full px-4 py-2 text-left text-sm text-gray-300 hover:bg-slate-700 hover:text-white flex items-center gap-2"
              >
                <UserCircleIcon />
                Convert to shared session...
              </button>
            )}
            <button
              onClick={() => handleMenuAction('end-session')}
              className="w-full px-4 py-2 text-left text-sm text-red-400 hover:bg-slate-700 hover:text-red-300 flex items-center gap-2"
            >
              <StopIcon />
              End Session
            </button>
            {!isMainWorktree && (
              <button
                onClick={() => handleMenuAction('delete-worktree')}
                className="w-full px-4 py-2 text-left text-sm text-red-400 hover:bg-slate-700 hover:text-red-300 flex items-center gap-2"
              >
                <TrashIcon />
                Delete Worktree
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
