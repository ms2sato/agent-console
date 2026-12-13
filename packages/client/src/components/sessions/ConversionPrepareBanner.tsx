import { useState } from 'react';
import type { AgentActivityState, PrepareForConversion, Session } from '@agent-console/shared';
import { cancelConversionPrepare, remindConversionPrepare } from '../../lib/api';
import { Spinner } from '../ui/Spinner';
import { ConversionResultNotice } from './ConversionResultNotice';
import { getActivityStateLabel } from './sessionStatus';
import { useConvertToSharedEligibility } from './hooks/useConvertToSharedEligibility';
import type { BannerConversion } from './hooks/useBannerConversion';

export interface ConversionPrepareBannerProps {
  session: Session;
  workerActivityStates: Record<string, AgentActivityState>;
  conversion: BannerConversion;
}

/**
 * Non-modal banner for the prepare step before a conversion to a shared session,
 * and for the conversion started from it. The entry is the server's
 * (`session.prepareForConversion`); only the convert request and its outcome are
 * client state.
 */
export function ConversionPrepareBanner({ session, workerActivityStates, conversion }: ConversionPrepareBannerProps) {
  const prepare = session.prepareForConversion;
  const { isSubmitting } = conversion;
  // An answer given for an earlier prepare says nothing about this one.
  const result = prepare && prepare.startedAt !== conversion.preparedAt ? null : conversion.result;
  const showPrepare = !!prepare && !isSubmitting && result?.kind !== 'outcome';

  if (!isSubmitting && !showPrepare && !result) return null;

  return (
    <section
      aria-label="Shared session preparation"
      className="bg-slate-800 border-b border-slate-600 px-3 py-2 shrink-0 max-h-[50%] overflow-y-auto space-y-2 text-sm text-gray-300"
    >
      {/* Live regions stay mounted while empty so that a change of their text is
          announced; `empty:absolute` keeps an empty one out of the layout. */}
      <div role="status" className="flex items-center gap-2 empty:absolute">
        {isSubmitting && (
          <>
            <Spinner size="sm" />
            Converting...
          </>
        )}
      </div>
      {result && (
        <ConversionResultNotice result={result} account={conversion.account ?? 'the repository’s shared account'} />
      )}
      {showPrepare ? (
        <PrepareStatus
          key={prepare.startedAt}
          session={session}
          prepare={prepare}
          activityState={workerActivityStates[prepare.workerId] ?? 'unknown'}
          conversion={conversion}
        />
      ) : (
        result && (
          <button type="button" onClick={conversion.dismiss} className="btn text-xs bg-slate-700 hover:bg-slate-600">
            Close
          </button>
        )
      )}
    </section>
  );
}

function PrepareStatus({
  session,
  prepare,
  activityState,
  conversion,
}: {
  session: Session;
  prepare: PrepareForConversion;
  activityState: AgentActivityState;
  conversion: BannerConversion;
}) {
  const { canConvert, sharedAccountUsername } = useConvertToSharedEligibility(
    session,
    session.type === 'worktree' ? session.repositoryId : '',
  );
  const [pending, setPending] = useState({ remind: false, cancel: false });
  const [error, setError] = useState<string | null>(null);

  const run = async (action: 'remind' | 'cancel', request: () => Promise<void>) => {
    setPending((prev) => ({ ...prev, [action]: true }));
    setError(null);
    try {
      await request();
      // An earlier refusal is about a prepare that no longer exists.
      if (action === 'cancel') conversion.dismiss();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request failed.');
    } finally {
      setPending((prev) => ({ ...prev, [action]: false }));
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span className="font-medium">The agent was asked to prepare for the conversion.</span>
        {activityState !== 'unknown' && <span>Agent: {getActivityStateLabel(activityState)}</span>}
        <span>Conditional wakeups: {prepare.wakeupCount}</span>
        <span>Background processes: {prepare.runProcessCount}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className="text-green-400 empty:absolute">
          {prepare.ready ? 'Ready to convert.' : null}
        </p>
        {!prepare.ready && (
          <>
            <p className="text-yellow-400">Waiting for the agent to finish preparing.</p>
            {canConvert && (
              <button
                type="button"
                onClick={() => run('remind', () => remindConversionPrepare(session.id))}
                disabled={pending.remind}
                className="btn text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Ask the agent again
              </button>
            )}
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="text-red-400 break-words">
          {error}
        </p>
      )}
      {canConvert && (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => conversion.convert(sharedAccountUsername, prepare.startedAt)}
            disabled={!prepare.ready || pending.cancel}
            className="btn text-xs bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Convert
          </button>
          <button
            type="button"
            onClick={() => run('cancel', () => cancelConversionPrepare(session.id))}
            disabled={pending.cancel}
            className="btn text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
