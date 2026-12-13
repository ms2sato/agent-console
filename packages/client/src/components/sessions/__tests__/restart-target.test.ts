import { describe, it, expect } from 'bun:test';
import type { Worker } from '@agent-console/shared';
import { findRestartTargetWorker, type RestartTargetWorker } from '../restart-target';
import { createTerminalAgentWorker } from '../../../test/terminal-agent-fixtures';

const shell: Worker = { id: 'shell', type: 'terminal', name: 'Shell', createdAt: 'x', activated: true };
const embedded = { id: 'embedded', type: 'embedded-agent' } as RestartTargetWorker;
const agent = createTerminalAgentWorker();

describe('findRestartTargetWorker', () => {
  it('returns the first agent or embedded-agent worker, skipping other types', () => {
    expect(findRestartTargetWorker([shell, embedded, agent])).toBe(embedded);
    expect(findRestartTargetWorker([shell, agent, embedded])).toBe(agent);
  });

  it('returns undefined for no workers, or none of either type', () => {
    expect(findRestartTargetWorker([])).toBeUndefined();
    expect(findRestartTargetWorker([shell])).toBeUndefined();
  });
});
