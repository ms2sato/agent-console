import type { AgentWorker } from '@agent-console/shared';
import { useAgentParameterCapabilities } from '../agents/AgentParameterFields';

/**
 * The model override stored for a terminal agent worker, which its next spawn
 * uses -- not necessarily what is running. Nothing for an agent that takes no
 * model.
 */
export function TerminalAgentModelLine({ worker }: { worker: AgentWorker }) {
  const capabilities = useAgentParameterCapabilities({ kind: 'terminal', agentId: worker.agentId });
  if (!capabilities?.model) return null;

  return (
    <span className="text-gray-400 text-xs shrink-0 max-w-full truncate">
      Model: {worker.model ?? 'default'}
    </span>
  );
}
