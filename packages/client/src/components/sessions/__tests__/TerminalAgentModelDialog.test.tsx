// NOTE: This test injects schema-derived fields directly via the mock
// factory and DOES NOT exercise the WebSocket/valibot parse path.
// Schema-level wire validation lives in packages/integration/src/.
// Adding a new derived field requires updating BOTH places.
import { describe, it, expect, mock, afterEach, beforeEach } from 'bun:test';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentWorker } from '@agent-console/shared';
import { TerminalAgentModelDialog } from '../TerminalAgentModelDialog';
import { PARAMETER_AGENTS, createTerminalAgentWorker } from '../../../test/terminal-agent-fixtures';
import { completeWireBody } from '../../../test/wire-fixtures';

const originalFetch = globalThis.fetch;
let patchBodies: unknown[];
let patchResponse: () => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(completeWireBody(body)), { status });
}

beforeEach(() => {
  patchBodies = [];
  patchResponse = () => json({ worker: createTerminalAgentWorker() });
  const fetchStub = mock((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PATCH' && url.endsWith('/api/sessions/session-1/workers/agent-worker')) {
      patchBodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(patchResponse());
    }
    if (url.includes('/embedded-agents')) return Promise.resolve(json({ embeddedAgents: [] }));
    return Promise.resolve(json({ agents: PARAMETER_AGENTS }));
  });
  globalThis.fetch = Object.assign(fetchStub, { preconnect: () => {} }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderDialog(worker: AgentWorker) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = mock((_open: boolean) => {});
  const ui = (current: AgentWorker) => (
    <QueryClientProvider client={queryClient}>
      <TerminalAgentModelDialog open onOpenChange={onOpenChange} sessionId="session-1" worker={current} />
    </QueryClientProvider>
  );
  const view = render(ui(worker));
  return { onOpenChange, update: (next: AgentWorker) => view.rerender(ui(next)) };
}

const modelInput = () => screen.findByRole<HTMLInputElement>('textbox', { name: 'Model' });
const save = () => screen.getByRole('button', { name: 'Save' });

describe('TerminalAgentModelDialog', () => {
  it('shows the stored value, prefills the field and says when it applies', async () => {
    renderDialog(createTerminalAgentWorker({ model: 'opus' }));

    expect((await modelInput()).value).toBe('opus');
    expect(screen.getByText('Model: opus')).toBeTruthy();
    expect(screen.getByText('Applies the next time this worker starts (resume or restart).')).toBeTruthy();
  });

  it('shows "default" and no effort field or line for an agent without the effort placeholder', async () => {
    renderDialog(createTerminalAgentWorker({ reasoningEffort: 'high' }));

    expect((await modelInput()).value).toBe('');
    expect(screen.getByText('Model: default')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Reasoning effort' })).toBeNull();
    expect(screen.queryByText(/Reasoning effort:/)).toBeNull();
  });

  it('saves, stays open, and shows the new value only once the worker prop carries it', async () => {
    const user = userEvent.setup();
    const { onOpenChange, update } = renderDialog(createTerminalAgentWorker({ model: 'opus' }));

    const input = await modelInput();
    await user.clear(input);
    await user.type(input, 'sonnet');
    await user.click(save());

    await waitFor(() => expect(patchBodies).toEqual([{ model: 'sonnet' }]));
    // The button reads "Save" again only once the request has finished.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' }) !== null).toBe(true));
    expect(screen.getByText('Model: opus')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();

    update(createTerminalAgentWorker({ model: 'sonnet' }));
    expect(screen.getByText('Model: sonnet')).toBeTruthy();
  });

  it('sends null for a cleared field', async () => {
    const user = userEvent.setup();
    renderDialog(createTerminalAgentWorker({ model: 'opus' }));

    await user.clear(await modelInput());
    await user.click(save());

    await waitFor(() => expect(patchBodies).toEqual([{ model: null }]));
  });

  it('shows and saves the effort field for an agent with the placeholder', async () => {
    const user = userEvent.setup();
    renderDialog(createTerminalAgentWorker({ agentId: 'with-effort', reasoningEffort: 'low' }));

    const effort = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Reasoning effort' });
    expect(effort.value).toBe('low');
    expect(screen.getByText('Reasoning effort: low')).toBeTruthy();
    await user.clear(effort);
    await user.type(effort, 'high');
    await user.click(save());

    await waitFor(() => expect(patchBodies).toEqual([{ model: null, reasoningEffort: 'high' }]));
  });

  it('shows the busy sentence on a conflict and keeps the entered value', async () => {
    const user = userEvent.setup();
    patchResponse = () =>
      json({ error: 'server detail', code: 'session_conversion_conflict' }, 409);
    renderDialog(createTerminalAgentWorker());

    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'This session is busy (resuming, converting or being deleted). Try again in a moment.',
    );
    expect((await modelInput()).value).toBe('sonnet');
  });

  it('shows the server message for a validation refusal', async () => {
    const user = userEvent.setup();
    patchResponse = () => json({ error: 'its continueTemplate has no model placeholder' }, 400);
    renderDialog(createTerminalAgentWorker({ agentId: 'resume-drops-model' }));

    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'its continueTemplate has no model placeholder',
    );
  });
});
