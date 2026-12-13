import type { ConvertToSharedResponse } from '../../lib/api';

export type ConversionResult =
  | { kind: 'outcome'; response: ConvertToSharedResponse }
  | { kind: 'rejected'; message: string }
  // The agent could not be asked to prepare. Nothing was attempted on the session.
  | { kind: 'prepare-failed'; reason: string }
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

function presentResult(result: ConversionResult, account: string): Presentation {
  if (result.kind === 'rejected') {
    return { tone: 'error', title: 'The session was not converted.', detail: result.message };
  }
  if (result.kind === 'prepare-failed') {
    return { tone: 'error', title: 'The agent could not be asked to prepare', detail: result.reason };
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

/** What a conversion (or the request to prepare for one) answered. */
export function ConversionResultNotice({
  result,
  account,
  className = '',
}: {
  result: ConversionResult;
  account: string;
  className?: string;
}) {
  const presentation = presentResult(result, account);
  const cancelledWakeups = result.kind === 'outcome' ? result.response.cancelledWakeups : null;

  return (
    <div role="status" className={`rounded border p-3 text-sm space-y-2 ${TONE_CLASS[presentation.tone]} ${className}`}>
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
  );
}
