import type { AgentWorker, Worker } from '@agent-console/shared';
import { hasParameterField, useAgentParameterCapabilities } from '../agents/AgentParameterFields';

export type RestartTargetWorker = Extract<Worker, { type: 'agent' | 'embedded-agent' }>;

/**
 * The worker the session menu's "Restart Session" acts on: the first worker of
 * type 'agent' or 'embedded-agent'.
 */
export function findRestartTargetWorker(workers: Worker[]): RestartTargetWorker | undefined {
  return workers.find(
    (worker): worker is RestartTargetWorker =>
      worker.type === 'agent' || worker.type === 'embedded-agent',
  );
}

/**
 * The single visibility rule of the session menu's "Model..." item: the worker
 * it acts on, or `undefined` when the item is not offered. Offered when the
 * Restart target is a terminal agent whose agent has a parameter to set.
 */
export function useModelMenuWorker(workers: Worker[]): AgentWorker | undefined {
  const target = findRestartTargetWorker(workers);
  const terminalAgent = target?.type === 'agent' ? target : undefined;
  const capabilities = useAgentParameterCapabilities(
    terminalAgent && { kind: 'terminal', agentId: terminalAgent.agentId },
  );
  return capabilities && hasParameterField(capabilities) ? terminalAgent : undefined;
}
