import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from '../ui/alert-dialog';
import {
  ApiError,
  ConversionFailedError,
  ConvertOutcomeUnknownError,
  convertSessionToShared,
  getSession,
  type ConvertToSharedResponse,
} from '../../lib/api';
import { artifactKeys, bookmarkKeys } from '../../lib/query-keys';

export interface ConvertToSharedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  sessionTitle?: string;
  /** The shared account bound to the session's repository. */
  sharedAccountUsername: string | null;
}

type Result =
  | { kind: 'outcome'; response: ConvertToSharedResponse }
  | { kind: 'rejected'; message: string }
  // `runningAsPreviousOwner` is set only for a conflict raised after the session was paused.
  | { kind: 'conflict'; code: string | undefined; message: string; runningAsPreviousOwner: boolean | undefined }
  // The conversion failed and the owner is unchanged.
  | { kind: 'not-completed'; reason: string; runningAsPreviousOwner: boolean | undefined }
  // The request got no HTTP response, so nobody knows whether the server converted
  // the session. `ownership` is what a follow-up read of the session found.
  | { kind: 'unknown'; cause: 'connection' | 'response'; ownership: 'checking' | 'shared' | 'not-shared' | 'unverified' };

type Tone = 'success' | 'warning' | 'error';

interface Presentation {
  tone: Tone;
  title: string;
  detail: string;
  note?: string;
}

const PAUSED_NOTE = 'The session is paused. Resume it by hand from the dashboard.';

function notCompletedNote(runningAsPreviousOwner: boolean | undefined): string | undefined {
  if (runningAsPreviousOwner === true) return undefined;
  return runningAsPreviousOwner === false
    ? PAUSED_NOTE
    : 'It is not known whether the session is running. Check it, and resume it by hand if it is paused.';
}

function presentResult(result: Result, account: string): Presentation {
  if (result.kind === 'rejected') {
    return { tone: 'error', title: 'The session was not converted.', detail: result.message };
  }
  if (result.kind === 'not-completed') {
    return {
      tone: 'error',
      title: 'The conversion did not complete. The session is still a personal session.',
      detail: result.reason,
      note: notCompletedNote(result.runningAsPreviousOwner),
    };
  }
  if (result.kind === 'conflict') {
    if (result.code === 'session_already_shared') {
      return { tone: 'warning', title: 'This session is already a shared session.', detail: result.message };
    }
    const retry = `Check the session and try again. (${result.message})`;
    return {
      tone: 'warning',
      title: 'Another request changed this session at the same time.',
      // Once the session has been paused, "nothing was changed" is no longer true to say.
      detail: result.runningAsPreviousOwner === undefined ? `Nothing was changed by this request. ${retry}` : retry,
      note: result.runningAsPreviousOwner === false ? PAUSED_NOTE : undefined,
    };
  }
  if (result.kind === 'unknown') {
    const title =
      result.cause === 'connection'
        ? 'The connection was lost, so it is not known whether the session was converted.'
        : 'The server\u2019s answer could not be used, so it is not known whether the session was converted.';
    switch (result.ownership) {
      case 'checking':
        return { tone: 'warning', title, detail: 'Checking the session...' };
      case 'shared':
        return { tone: 'success', title, detail: `The session now runs as ${account}.` };
      case 'not-shared':
        return { tone: 'warning', title, detail: 'The session is still a personal session at this moment. The conversion may still be finishing; check the session again in a moment.' };
      case 'unverified':
        return { tone: 'warning', title, detail: 'The current owner could not be read. Check the session before trying again.' };
      default: {
        const _exhaustive: never = result.ownership;
        return _exhaustive;
      }
    }
  }
  const { response } = result;
  switch (response.outcome) {
    case 'converted':
      return {
        tone: 'success',
        title: `Converted. This session now runs as ${account}.`,
        detail: 'Every team member can operate it now.',
      };
    case 'converted-handoff-pending':
      return {
        tone: 'warning',
        title: `Converted to ${account}, but the agent has not started yet.`,
        detail: response.message,
      };
    case 'rolled-back':
      return {
        tone: 'error',
        title: 'The session was not converted. It keeps running as before.',
        detail: response.message,
      };
    case 'rolled-back-paused':
      return {
        tone: 'error',
        title: 'The conversion failed and was reverted, but the session is paused.',
        detail: `Resume it from the dashboard. ${response.message}`,
      };
    case 'rollback-failed':
      return {
        tone: 'error',
        title: `The conversion failed and could not be reverted. The session is left paused under the shared account ${account}.`,
        detail: response.message,
      };
    default: {
      const _exhaustive: never = response;
      return _exhaustive;
    }
  }
}

const TONE_CLASS: Record<Tone, string> = {
  success: 'border-green-700 bg-green-900/30 text-green-300',
  warning: 'border-yellow-700 bg-yellow-900/30 text-yellow-300',
  error: 'border-red-700 bg-red-900/30 text-red-300',
};

/**
 * Confirmation dialog for converting a personal worktree session into a shared
 * session. The dialog stays open after the request so the outcome and the
 * cancelled conditional wakeups can be read; "Close" dismisses it.
 */
export function ConvertToSharedDialog({
  open,
  onOpenChange,
  sessionId,
  sessionTitle,
  sharedAccountUsername,
}: ConvertToSharedDialogProps) {
  const queryClient = useQueryClient();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  // The state flag disables the button on the next render; the ref closes the
  // window before that render, so a fast double click cannot send twice.
  const inFlightRef = useRef(false);
  // Identifies the submission that owns the current result. A new submission is
  // always preceded by a close (a result leaves only Close on screen), and close
  // and unmount bump the counter, so a read started by an earlier submission
  // finds a different value when it finishes and must not touch the result or
  // the caches.
  const submissionRef = useRef(0);
  useEffect(
    () => () => {
      submissionRef.current += 1;
    },
    [],
  );

  const account = sharedAccountUsername ?? 'the repository’s shared account';

  const handleOpenChange = (next: boolean) => {
    if (!next && inFlightRef.current) return;
    if (!next) {
      submissionRef.current += 1;
      setResult(null);
    }
    onOpenChange(next);
  };

  const handleConvert = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsSubmitting(true);
    const submission = submissionRef.current;
    // Released as soon as the POST has an outcome, so Close and Escape work
    // while the follow-up refreshes below are still running.
    const release = () => {
      inFlightRef.current = false;
      setIsSubmitting(false);
    };

    let response: ConvertToSharedResponse;
    try {
      response = await convertSessionToShared(sessionId);
    } catch (err) {
      if (err instanceof ConversionFailedError && err.code === 'conversion_not_completed') {
        setResult({ kind: 'not-completed', reason: err.message, runningAsPreviousOwner: err.runningAsPreviousOwner });
        release();
      } else if (err instanceof ApiError && err.status === 409) {
        const runningAsPreviousOwner = err instanceof ConversionFailedError ? err.runningAsPreviousOwner : undefined;
        setResult({ kind: 'conflict', code: err.code, message: err.message, runningAsPreviousOwner });
        release();
      } else if (err instanceof ApiError) {
        setResult({ kind: 'rejected', message: err.message });
        release();
      } else {
        // No usable answer (no HTTP response, or a 2xx/5xx that does not say what
        // happened): the server may or may not have converted the session.
        const cause = err instanceof ConvertOutcomeUnknownError ? 'response' : 'connection';
        setResult({ kind: 'unknown', cause, ownership: 'checking' });
        release();
        await refreshOwnership(submission);
      }
      return;
    }

    setResult({ kind: 'outcome', response });
    release();
    // The WebSocket announcement refreshes these too; this covers the REST
    // response arriving first.
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: artifactKeys.list() }),
      queryClient.invalidateQueries({ queryKey: bookmarkKeys.list() }),
    ]);
  };

  const refreshOwnership = async (submission: number) => {
    let ownership: 'shared' | 'not-shared' | 'unverified';
    try {
      const session = await getSession(sessionId);
      ownership = session === null ? 'unverified' : session.isShared ? 'shared' : 'not-shared';
    } catch {
      ownership = 'unverified';
    }
    // Ignore the answer when the dialog was closed or unmounted, or a later
    // submission owns the result now.
    if (submissionRef.current !== submission) return;
    setResult((prev) => (prev?.kind === 'unknown' ? { ...prev, ownership } : prev));
    if (ownership === 'shared') {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: artifactKeys.list() }),
        queryClient.invalidateQueries({ queryKey: bookmarkKeys.list() }),
      ]);
    }
  };

  const presentation = result ? presentResult(result, account) : null;
  const cancelledWakeups = result?.kind === 'outcome' ? result.response.cancelledWakeups : null;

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
              <ul className="list-disc pl-5 space-y-1 text-sm">
                <li>Every team member will be able to operate the session.</li>
                <li>The output already on screen stays visible.</li>
                <li>
                  Each agent’s conversation is carried over to the shared account, and the team can read it.
                </li>
                <li>If a conversation cannot be carried over, the session is not converted.</li>
                <li>The agent receives a message when the conversion is complete.</li>
                <li>Artifacts and bookmarks move too.</li>
                <li>Conditional wakeups are cancelled and must be created again.</li>
                <li>There is no way back to a personal session in this version.</li>
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {presentation && (
          <div role="status" className={`mb-4 rounded border p-3 text-sm space-y-2 ${TONE_CLASS[presentation.tone]}`}>
            <p className="font-medium">{presentation.title}</p>
            <p className="break-words">{presentation.detail}</p>
            {presentation.note && <p>{presentation.note}</p>}
            {cancelledWakeups && (
              <div>
                {cancelledWakeups.length === 0 ? (
                  <p>No conditional wakeups were cancelled.</p>
                ) : (
                  <>
                    <p>
                      Cancelled conditional wakeups ({cancelledWakeups.length}). Create them again if you still
                      need them:
                    </p>
                    <ul className="list-disc pl-5 space-y-1">
                      {cancelledWakeups.map((wakeup) => (
                        <li key={wakeup.id}>
                          every {wakeup.intervalSeconds}s: <code className="break-all">{wakeup.conditionScript}</code>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <AlertDialogFooter>
          {result ? (
            <AlertDialogCancel>Close</AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel disabled={isSubmitting}>Cancel</AlertDialogCancel>
              <button
                onClick={handleConvert}
                disabled={isSubmitting}
                className="btn bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting ? 'Converting...' : 'Convert to shared session'}
              </button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
