import type { AgentWorker } from '@agent-console/shared';

/** Agent definitions covering each way a command template can take parameters. */
export const PARAMETER_AGENTS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    isBuiltIn: true,
    commandTemplate: 'claude {{model:+--model}} {{prompt}}',
    continueTemplate: 'claude {{model:+--model}} -c',
  },
  {
    id: 'with-effort',
    name: 'With Effort',
    commandTemplate: 'run {{model:+-m}} {{effort:+-e}} {{prompt}}',
  },
  {
    id: 'resume-drops-model',
    name: 'Resume Drops Model',
    commandTemplate: 'run {{model:+-m}} {{prompt}}',
    continueTemplate: 'run -c',
  },
  { id: 'no-params', name: 'No Params', commandTemplate: 'run {{prompt}}' },
];

export function createTerminalAgentWorker(overrides: Partial<AgentWorker> = {}): AgentWorker {
  return {
    id: 'agent-worker',
    type: 'agent',
    agentId: 'claude-code',
    name: 'Claude',
    createdAt: '2026-01-01T00:00:00.000Z',
    activated: true,
    ...overrides,
  };
}
