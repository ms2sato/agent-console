// NOTE: This test injects schema-derived fields directly via the mock
// factory and DOES NOT exercise the WebSocket/valibot parse path.
// Schema-level wire validation lives in packages/integration/src/.
// Adding a new derived field requires updating BOTH places.
import { describe, it, expect, mock, afterEach, beforeEach } from 'bun:test';
import { StrictMode } from 'react';
import { act, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentWorker } from '@agent-console/shared';
import { TerminalAgentModelDialog } from '../TerminalAgentModelDialog';
import { PARAMETER_AGENTS, createTerminalAgentWorker } from './terminal-agent-fixtures';
import { completeWireBody } from '../../../test/wire-fixtures';

const originalFetch = globalThis.fetch;
let patchBodies: unknown[];
let patchResponse: () => Response | Promise<Response>;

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
  const ui = (current: AgentWorker, open: boolean) => (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TerminalAgentModelDialog open={open} onOpenChange={onOpenChange} sessionId="session-1" worker={current} />
      </QueryClientProvider>
    </StrictMode>
  );
  const view = render(ui(worker, true));
  return { onOpenChange, update: (next: AgentWorker, open = true) => view.rerender(ui(next, open)) };
}

/** Holds the next PATCH open until the returned function resolves it with a success. */
function holdPatch(): () => Promise<void> {
  let resolvePatch: (response: Response) => void = () => {};
  patchResponse = () =>
    new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });
  return () =>
    act(async () => {
      resolvePatch(json({ worker: createTerminalAgentWorker() }));
      // Lets the request and the submit handler run to the end.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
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

  it('closes on a successful save, and the stored line still comes from the worker prop', async () => {
    const user = userEvent.setup();
    const { onOpenChange, update } = renderDialog(createTerminalAgentWorker({ model: 'opus' }));

    const input = await modelInput();
    await user.clear(input);
    await user.type(input, 'sonnet');
    await user.click(save());

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(patchBodies).toEqual([{ model: 'sonnet' }]);
    expect(screen.getByText('Model: opus')).toBeTruthy();

    update(createTerminalAgentWorker({ model: 'sonnet' }));
    expect(screen.getByText('Model: sonnet')).toBeTruthy();
  });

  it('does not close anything when a save resolves after the dialog was dismissed and reopened', async () => {
    const user = userEvent.setup();
    const resolveSave = holdPatch();
    const worker = createTerminalAgentWorker();
    const { onOpenChange, update } = renderDialog(worker);
    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    await user.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    update(worker, false);
    expect(screen.queryByRole('dialog') === null).toBe(true);
    update(worker, true);
    onOpenChange.mockClear();
    await resolveSave();

    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('does not close when a save resolves after the form was remounted for another agent', async () => {
    const user = userEvent.setup();
    const resolveSave = holdPatch();
    const { onOpenChange, update } = renderDialog(createTerminalAgentWorker());
    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    update(createTerminalAgentWorker({ agentId: 'with-effort' }));
    await resolveSave();

    expect(onOpenChange).not.toHaveBeenCalled();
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

  it.each(['session_conversion_conflict', 'session_pausing'])('shows the busy sentence on a 409 %s and keeps the entered value', async (code) => {
    const user = userEvent.setup();
    patchResponse = () =>
      json({ error: 'server detail', code }, 409);
    const { onOpenChange } = renderDialog(createTerminalAgentWorker());

    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'This session is busy (resuming, converting or being deleted). Try again in a moment.',
    );
    expect((await modelInput()).value).toBe('sonnet');
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('shows the server message for a validation refusal', async () => {
    const user = userEvent.setup();
    patchResponse = () => json({ error: 'its continueTemplate has no model placeholder' }, 400);
    const { onOpenChange } = renderDialog(createTerminalAgentWorker({ agentId: 'resume-drops-model' }));

    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    expect((await screen.findByRole('alert')).textContent).toBe(
      'its continueTemplate has no model placeholder',
    );
    expect((await modelInput()).value).toBe('sonnet');
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('locks the form while a save is pending, unlocks it on failure, and lets a retry succeed', async () => {
    const user = userEvent.setup();
    let fail: () => void = () => {};
    patchResponse = () =>
      new Promise<Response>((resolve) => {
        fail = () => resolve(json({ error: 'refused' }, 400));
      });
    const { onOpenChange } = renderDialog(createTerminalAgentWorker({ agentId: 'with-effort' }));

    const inputs = () =>
      ['Model', 'Reasoning effort'].map((name) => screen.getByRole<HTMLInputElement>('textbox', { name }));
    await user.type(await modelInput(), 'sonnet');
    await user.click(save());

    const pending = await screen.findByRole<HTMLButtonElement>('button', { name: 'Saving...' });
    expect(pending.disabled).toBe(true);
    expect(inputs().map((input) => input.disabled)).toEqual([true, true]);

    fail();
    expect((await screen.findByRole('alert')).textContent).toBe('refused');
    expect((save() as HTMLButtonElement).disabled).toBe(false);
    expect(inputs().map((input) => input.disabled)).toEqual([false, false]);
    expect(onOpenChange).not.toHaveBeenCalled();

    patchResponse = () => json({ worker: createTerminalAgentWorker() });
    await user.click(save());

    await waitFor(() => expect(patchBodies.length).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alert') === null).toBe(true));
    expect(patchBodies[1]).toEqual({ model: 'sonnet', reasoningEffort: null });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('drops the typed draft when the same worker switches to another agent', async () => {
    const user = userEvent.setup();
    const { update } = renderDialog(createTerminalAgentWorker({ model: 'opus' }));
    await user.type(await modelInput(), '-draft');

    update(createTerminalAgentWorker({ agentId: 'with-effort' }));

    expect((await modelInput()).value).toBe('');
  });
});
