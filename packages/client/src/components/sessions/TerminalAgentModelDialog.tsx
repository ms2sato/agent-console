import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentWorker } from '@agent-console/shared';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { AgentParameterFields, useAgentParameterCapabilities } from '../agents/AgentParameterFields';
import { ApiError, updateTerminalAgentWorker } from '../../lib/api';

/** 409 codes that mean "try again later"; their server message is not shown. */
const SESSION_BUSY_CODES = new Set(['session_conversion_conflict', 'session_pausing']);

const SESSION_BUSY_MESSAGE =
  'This session is busy (resuming, converting or being deleted). Try again in a moment.';

export interface TerminalAgentModelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  /** The stored values shown come from this object, so pass the live session's worker. */
  worker: AgentWorker | undefined;
}

export function TerminalAgentModelDialog({
  open,
  onOpenChange,
  sessionId,
  worker,
}: TerminalAgentModelDialogProps) {
  return (
    <Dialog open={open && worker !== undefined} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Model</DialogTitle>
          <DialogDescription>
            Applies the next time this worker starts (resume or restart).
          </DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so the fields are prefilled anew each time. */}
        {worker && (
          // An agent switch keeps the worker id, and a draft typed for the old agent must not survive it.
          <ModelForm
            key={`${worker.id}:${worker.agentId}`}
            sessionId={sessionId}
            worker={worker}
            onSaved={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ModelFormProps {
  sessionId: string;
  worker: AgentWorker;
  onSaved: () => void;
}

function ModelForm({ sessionId, worker, onSaved }: ModelFormProps) {
  const [model, setModel] = useState(worker.model ?? '');
  const [reasoningEffort, setReasoningEffort] = useState(worker.reasoningEffort ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selection = { kind: 'terminal', agentId: worker.agentId } as const;
  const capabilities = useAgentParameterCapabilities(selection);
  const showModel = capabilities?.model ?? false;
  const showReasoningEffort = capabilities?.reasoningEffort ?? false;
  const isMountedRef = useRef(true);

  useEffect(() => {
    // Set here too: StrictMode runs the cleanup once before the form is really gone.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setIsSaving(true);
    setError(null);
    try {
      await updateTerminalAgentWorker(sessionId, worker.id, {
        ...(showModel ? { model: model.trim() || null } : {}),
        ...(showReasoningEffort ? { reasoningEffort: reasoningEffort.trim() || null } : {}),
      });
    } catch (err) {
      if (err instanceof ApiError && err.code !== undefined && SESSION_BUSY_CODES.has(err.code)) {
        setError(SESSION_BUSY_MESSAGE);
      } else {
        setError(err instanceof Error ? err.message : 'Failed to update worker');
      }
      return;
    } finally {
      setIsSaving(false);
    }
    // The owner closes whichever dialog is active, so a form that is gone must stay silent.
    if (isMountedRef.current) onSaved();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="text-sm text-gray-300 break-all">
        <p>Model: {worker.model ?? 'default'}</p>
        {showReasoningEffort && <p>Reasoning effort: {worker.reasoningEffort ?? 'default'}</p>}
      </div>
      <AgentParameterFields
        selection={selection}
        model={model}
        reasoningEffort={reasoningEffort}
        contextWindowTokens={undefined}
        onModelChange={setModel}
        onReasoningEffortChange={setReasoningEffort}
        onContextWindowTokensChange={() => {}}
        disabled={isSaving}
      />
      {error && <p className="text-sm text-red-400 break-words" role="alert">{error}</p>}
      <DialogFooter>
        <button type="submit" className="btn btn-primary" disabled={isSaving}>
          {isSaving ? 'Saving...' : 'Save'}
        </button>
      </DialogFooter>
    </form>
  );
}
