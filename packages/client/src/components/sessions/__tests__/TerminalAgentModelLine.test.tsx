// NOTE: This test injects schema-derived fields directly via the mock
// factory and DOES NOT exercise the WebSocket/valibot parse path.
// Schema-level wire validation lives in packages/integration/src/.
// Adding a new derived field requires updating BOTH places.
import { describe, it, expect, mock, afterEach, beforeEach } from 'bun:test';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentWorker } from '@agent-console/shared';
import { TerminalAgentModelLine } from '../TerminalAgentModelLine';
import { PARAMETER_AGENTS, createTerminalAgentWorker } from '../../../test/terminal-agent-fixtures';
import { completeWireBody } from '../../../test/wire-fixtures';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  const fetchStub = mock((input: RequestInfo | URL) => {
    const body = String(input).includes('/embedded-agents')
      ? { embeddedAgents: [] }
      : { agents: PARAMETER_AGENTS };
    return Promise.resolve(new Response(JSON.stringify(completeWireBody(body))));
  });
  globalThis.fetch = Object.assign(fetchStub, { preconnect: () => {} }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function renderLine(worker: AgentWorker) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TerminalAgentModelLine worker={worker} />
    </QueryClientProvider>,
  );
  // Both registries must have loaded before an absent line means anything.
  await waitFor(() => expect(queryClient.getQueryCache().getAll().length).toBe(2));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  return view;
}

describe('TerminalAgentModelLine', () => {
  it('shows the stored model', async () => {
    await renderLine(createTerminalAgentWorker({ model: 'opus' }));
    expect(screen.getByText('Model: opus')).toBeTruthy();
  });

  it('shows "default" when none is stored', async () => {
    await renderLine(createTerminalAgentWorker());
    expect(screen.getByText('Model: default')).toBeTruthy();
  });

  it('renders nothing for an agent whose template takes no model', async () => {
    const { container } = await renderLine(
      createTerminalAgentWorker({ agentId: 'no-params', model: 'opus' }),
    );
    expect(container.textContent).toBe('');
  });
});
