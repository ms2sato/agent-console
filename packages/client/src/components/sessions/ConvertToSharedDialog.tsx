import { useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from '../ui/alert-dialog';
import { ApiError, prepareConversion } from '../../lib/api';
import { ConversionResultNotice, type ConversionResult } from './ConversionResultNotice';
import { useConvertToShared } from './hooks/useConvertToShared';

export interface ConvertToSharedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  sessionTitle?: string;
  /** The shared account bound to the session's repository. */
  sharedAccountUsername: string | null;
  /** Whether the session has an agent worker, which is asked to prepare first. */
  hasAgentWorker: boolean;
}

/**
 * Confirmation dialog for converting a personal worktree session into a shared
 * session. With an agent worker, confirming asks the agent to prepare and closes
 * the dialog; the page's banner takes over. Without one (also when the server
 * answers that there is none to prepare), confirming converts and
 * the dialog stays open so the outcome and the cancelled conditional wakeups can
 * be read; "Close" dismisses it.
 */
export function ConvertToSharedDialog({
  open,
  onOpenChange,
  sessionId,
  sessionTitle,
  sharedAccountUsername,
  hasAgentWorker,
}: ConvertToSharedDialogProps) {
  const conversion = useConvertToShared(sessionId);
  const [isPreparing, setIsPreparing] = useState(false);
  const [prepareFailure, setPrepareFailure] = useState<ConversionResult | null>(null);
  const preparingRef = useRef(false);
  // Set when the server answered that there is no agent worker to prepare: the
  // dialog then takes its no-agent form, and confirming again converts.
  const [hasNothingToPrepare, setHasNothingToPrepare] = useState(false);
  const preparesFirst = hasAgentWorker && !hasNothingToPrepare;

  const account = sharedAccountUsername ?? 'the repository’s shared account';
  const result = prepareFailure ?? conversion.result;
  const isBusy = isPreparing || conversion.isSubmitting;

  const handleOpenChange = (next: boolean) => {
    if (!next && (preparingRef.current || conversion.isInFlight())) return;
    if (!next) {
      conversion.reset();
      setPrepareFailure(null);
      setHasNothingToPrepare(false);
    }
    onOpenChange(next);
  };

  const handlePrepare = async () => {
    if (preparingRef.current) return;
    preparingRef.current = true;
    setIsPreparing(true);
    try {
      const { prepareForConversion } = await prepareConversion(sessionId);
      if (prepareForConversion === null) {
        setHasNothingToPrepare(true);
      } else {
        onOpenChange(false);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'conversion_prepare_failed') {
        setPrepareFailure({ kind: 'prepare-failed', reason: err.message });
      } else if (err instanceof ApiError && err.status === 409) {
        setPrepareFailure({ kind: 'conflict', code: err.code, message: err.message, runningAsPreviousOwner: undefined });
      } else {
        setPrepareFailure({ kind: 'rejected', message: err instanceof Error ? err.message : 'The request failed.' });
      }
    } finally {
      preparingRef.current = false;
      setIsPreparing(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Convert to shared session</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                Convert{' '}
                <span className="font-medium text-gray-300">{sessionTitle || 'this session'}</span> into a
                shared session owned by{' '}
                <span className="font-medium text-gray-300">{account}</span>?
              </p>
              {preparesFirst && (
                <p>
                  The agent is first asked to stop background processes and delete conditional wakeups. You can
                  cancel before converting.
                </p>
              )}
              <ul className="list-disc pl-5 space-y-1 text-sm">
                <li>Every team member will be able to operate the session.</li>
                <li>The output already on screen stays visible.</li>
                <li>
                  Each agent’s conversation is carried over to the shared account, and the team can read it.
                </li>
                <li>If a conversation cannot be carried over, the session is not converted.</li>
                <li>The agent receives a message when the conversion is complete.</li>
                <li>Artifacts and bookmarks move too.</li>
                {!preparesFirst && <li>Conditional wakeups are cancelled and must be created again.</li>}
                <li>There is no way back to a personal session in this version.</li>
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {result && <ConversionResultNotice result={result} account={account} className="mb-4" />}

        <AlertDialogFooter>
          {result ? (
            <AlertDialogCancel>Close</AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel disabled={isBusy}>Cancel</AlertDialogCancel>
              <button
                onClick={preparesFirst ? handlePrepare : conversion.convert}
                disabled={isBusy}
                className="btn bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {conversion.isSubmitting ? 'Converting...' : 'Convert to shared session'}
              </button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
