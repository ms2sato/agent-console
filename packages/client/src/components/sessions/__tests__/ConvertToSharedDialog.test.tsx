import { describe, it, expect, mock, spyOn, afterEach, afterAll } from 'bun:test';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConvertToSharedDialog, type ConvertToSharedDialogProps } from '../ConvertToSharedDialog';
import { artifactKeys, bookmarkKeys } from '../../../lib/query-keys';
import { completeWireBody } from '../../../test/wire-fixtures';

const originalFetch = globalThis.fetch;

interface PendingRequest {
  respond: (status: number, body: unknown) => void;
  fail: (error: Error) => void;
}
let pending: PendingRequest[] = [];
const mockFetch = mock(
  (_input: string | URL | Request) =>
    new Promise<Response>((resolve, reject) => {
      pending.push({
        respond: (status, body) =>
          resolve(
            new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
          ),
        fail: reject,
      });
    }),
);
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} });

afterAll(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  cleanup();
  mockFetch.mockClear();
  pending = [];
});

const session = completeWireBody({
  session: {
    type: 'worktree',
    id: 'session-1',
    isShared: true,
    prepareForConversion: null,
    repositoryId: 'repo-1',
    repositoryName: 'repo',
    worktreeId: 'feat/x',
    isMainWorktree: false,
  },
}) as { session: unknown };

const report = {
  cancelledWakeups: [] as unknown[],
  movedArtifactIds: ['a1'],
  movedBookmarkIds: ['b1'],
  handoffWorkerId: 'w1',
};

const wakeup = {
  id: 'wake-1',
  sessionId: 'session-1',
  workerId: 'w1',
  intervalSeconds: 60,
  conditionScript: 'gh pr checks 12',
  onTrueMessage: 'checks done',
  createdAt: '2026-01-01T00:00:00Z',
  checkCount: 0,
  status: 'active',
};

function renderDialog(props: Partial<ConvertToSharedDialogProps> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // While `gate.hold` is set every invalidation stays pending until `gate.release()`.
  const gate: { hold: boolean; release: () => void; pendingPromise: Promise<void> | null } = {
    hold: false,
    release: () => {},
    pendingPromise: null,
  };
  const invalidate = spyOn(queryClient, 'invalidateQueries').mockImplementation(() => {
    if (!gate.hold) return Promise.resolve();
    gate.pendingPromise ??= new Promise<void>((resolve) => {
      gate.release = () => resolve();
    });
    return gate.pendingPromise;
  });
  const onOpenChange = mock(() => {});
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ConvertToSharedDialog
        open
        onOpenChange={onOpenChange}
        sessionId="session-1"
        sessionTitle="My session"
        sharedAccountUsername="team-shared"
        hasAgentWorker={false}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { ...view, onOpenChange, invalidate, gate };
}

async function clickConvert() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Convert to shared session' }));
  });
}

async function answer(status: number, body: unknown) {
  await waitFor(() => expect(pending.length).toBeGreaterThan(0));
  await act(async () => {
    pending[pending.length - 1].respond(status, body);
  });
}

describe('ConvertToSharedDialog', () => {
  describe('content', () => {
    it('names the target account and states every point from the design', () => {
      renderDialog();
      expect(screen.getByText('team-shared')).toBeTruthy();
      expect(screen.getByText('Every team member will be able to operate the session.')).toBeTruthy();
      expect(screen.getByText('The output already on screen stays visible.')).toBeTruthy();
      expect(
        screen.getByText('Each agent’s conversation is carried over to the shared account, and the team can read it.'),
      ).toBeTruthy();
      expect(screen.getByText('If a conversation cannot be carried over, the session is not converted.')).toBeTruthy();
      expect(screen.getByText('The agent receives a message when the conversion is complete.')).toBeTruthy();
      expect(screen.queryByText(/memo|new conversation/)).toBeNull();
      expect(screen.getByText('Artifacts and bookmarks move too.')).toBeTruthy();
      expect(screen.getByText('Conditional wakeups are cancelled and must be created again.')).toBeTruthy();
      expect(screen.getByText('There is no way back to a personal session in this version.')).toBeTruthy();
    });

    it('Cancel changes nothing: no request is sent and the dialog is asked to close', () => {
      const { onOpenChange } = renderDialog();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(mockFetch).not.toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  describe('submitting', () => {
    it('sends the request once and blocks a second send while it runs', async () => {
      renderDialog();
      await clickConvert();

      const button = screen.getByRole('button', { name: 'Converting...' }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        fireEvent.click(button);
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      await answer(200, { outcome: 'converted', ...session, ...report });
    });

    it('guards against a double click that lands before the next render', async () => {
      renderDialog();
      const button = screen.getByRole('button', { name: 'Convert to shared session' });
      await act(async () => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await answer(200, { outcome: 'converted', ...session, ...report });
    });

    it('does not close while the request runs', async () => {
      const { onOpenChange } = renderDialog();
      await clickConvert();
      await act(async () => {
        fireEvent.keyDown(document.body, { key: 'Escape' });
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      await answer(200, { outcome: 'converted', ...session, ...report });
    });
  });

  describe('while the list refreshes are slow', () => {
    it('Close works as soon as the POST outcome is shown, even if the refetch is still pending', async () => {
      const { onOpenChange, gate } = renderDialog();
      gate.hold = true;
      await clickConvert();
      await answer(200, { outcome: 'converted', ...session, ...report });
      expect(await screen.findByText('Converted. This session now runs as team-shared.')).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      gate.release();
    });

    it('keeps the lock while the POST itself is pending', async () => {
      const { onOpenChange } = renderDialog();
      await clickConvert();
      await act(async () => {
        fireEvent.keyDown(document.body, { key: 'Escape' });
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      await answer(200, { outcome: 'converted', ...session, ...report });
    });
  });

  describe('outcome messages', () => {
    it('converted: says so, lists none cancelled, and refreshes artifact and bookmark lists', async () => {
      const { invalidate } = renderDialog();
      await clickConvert();
      await answer(200, { outcome: 'converted', ...session, ...report });

      expect(await screen.findByText('Converted. This session now runs as team-shared.')).toBeTruthy();
      expect(screen.getByText('No conditional wakeups were cancelled.')).toBeTruthy();
      const keys = invalidate.mock.calls.map(([arg]) => JSON.stringify(arg?.queryKey));
      expect(keys).toContain(JSON.stringify(artifactKeys.list()));
      expect(keys).toContain(JSON.stringify(bookmarkKeys.list()));
      expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it('lists the cancelled wakeups from the response', async () => {
      renderDialog();
      await clickConvert();
      await answer(200, { outcome: 'converted', ...session, ...report, cancelledWakeups: [wakeup] });

      expect(await screen.findByText(/Cancelled conditional wakeups \(1\)/)).toBeTruthy();
      expect(screen.getByText('gh pr checks 12')).toBeTruthy();
      expect(screen.queryByText('No conditional wakeups were cancelled.')).toBeNull();
    });

    it('converted-handoff-pending: says the agent has not started and shows the server message as is', async () => {
      renderDialog();
      await clickConvert();
      await answer(200, {
        outcome: 'converted-handoff-pending',
        ...session,
        ...report,
        message: 'The message will be sent when it next starts, unless the server restarts first.',
      });

      expect(await screen.findByText('Converted to team-shared, but the agent has not started yet.')).toBeTruthy();
      expect(screen.getByText('The message will be sent when it next starts, unless the server restarts first.')).toBeTruthy();
      expect(screen.queryByText(/handoff/i)).toBeNull();
    });

    it('rejection: shows the server message', async () => {
      renderDialog();
      await clickConvert();
      await answer(403, { error: 'Only the session owner can convert it', code: 'forbidden' });

      expect(await screen.findByText('The session was not converted.')).toBeTruthy();
      expect(screen.getByText('Only the session owner can convert it')).toBeTruthy();
    });

    const CONFLICT_TITLE = 'This request could not run because of another request.';

    it('conflict (another conversion won): says nothing was changed', async () => {
      renderDialog();
      await clickConvert();
      await answer(409, { error: 'Session s was changed by another request', code: 'session_conversion_conflict' });

      expect(await screen.findByText(CONFLICT_TITLE)).toBeTruthy();
      expect(screen.getByText(/Nothing was changed by this request/)).toBeTruthy();
    });

    async function answerConflict(extra: Record<string, unknown>) {
      renderDialog();
      await clickConvert();
      await answer(409, { error: 'Session s was changed', code: 'session_conversion_conflict', ...extra });
      return screen.findByRole('status');
    }

    it('conflict before the pause (no running flag): the generic text, with nothing about a pause', async () => {
      const region = await answerConflict({});

      expect(screen.getByText(CONFLICT_TITLE)).toBeTruthy();
      expect(
        screen.getByText('Nothing was changed by this request. Check the session and try again. (Session s was changed)'),
      ).toBeTruthy();
      expect(region.textContent).not.toMatch(/paused/);
    });

    it('conflict after the pause, running again: keeps the cause, claims neither unchanged nor paused', async () => {
      const region = await answerConflict({ runningAsPreviousOwner: true });

      expect(screen.getByText(CONFLICT_TITLE)).toBeTruthy();
      expect(screen.getByText('Check the session and try again. (Session s was changed)')).toBeTruthy();
      expect(region.textContent).not.toMatch(/Nothing was changed|paused/);
    });

    it('conflict after the pause, not running again: says it is paused and must be resumed by hand', async () => {
      const region = await answerConflict({ runningAsPreviousOwner: false });

      expect(screen.getByText(CONFLICT_TITLE)).toBeTruthy();
      expect(screen.getByText('Check the session and try again. (Session s was changed)')).toBeTruthy();
      expect(screen.getByText('The session is paused. Resume it by hand from the dashboard.')).toBeTruthy();
      expect(region.textContent).not.toMatch(/Nothing was changed/);
    });

    it('conflict (the session is busy): shows the server text below the heading', async () => {
      const serverText = 'Session s is busy with another request: the session is being resumed';
      const region = await answerConflict({ error: serverText });

      expect(region.textContent).toBe(
        `${CONFLICT_TITLE}Nothing was changed by this request. Check the session and try again. (${serverText})`,
      );
    });

    it('conflict (already shared): says the session is already shared', async () => {
      renderDialog();
      await clickConvert();
      await answer(409, { error: 'Session s is already a shared session', code: 'session_already_shared' });

      expect(await screen.findByText('This session is already a shared session.')).toBeTruthy();
    });

    const REASON = 'Could not copy the conversation: no space left on device';
    const STILL_PERSONAL = 'The conversion did not complete. The session is still a personal session.';
    const PAUSED_NOTE = 'The session is paused. Resume it by hand from the dashboard.';
    const UNCONFIRMED_NOTE =
      'It is not known whether the session is running. Check it, and resume it by hand if it is paused.';

    async function answerNotCompleted(extra: Record<string, unknown>) {
      renderDialog();
      await clickConvert();
      await answer(409, { error: REASON, code: 'conversion_not_completed', ...extra });
      return screen.findByRole('status');
    }

    it('conversion not completed, running again: the server reason and still personal, no paused or conflict text', async () => {
      const region = await answerNotCompleted({ runningAsPreviousOwner: true });

      expect(screen.getByText(STILL_PERSONAL)).toBeTruthy();
      expect(screen.getByText(REASON)).toBeTruthy();
      expect(region.textContent).not.toMatch(/paused|This request could not run|Nothing was changed/);
      expect(pending.length).toBe(1);
    });

    it('conversion refused after an earlier attempt did not stop cleanly: shows that reason as the server sent it', async () => {
      const reason =
        'An earlier attempt to move this session did not stop cleanly. An administrator must confirm that no copy is still ' +
        'running for it and then remove only /var/lib/agent-console/conversion-manifests/s.stop-unconfirmed on the server before it can be moved.';
      renderDialog();
      await clickConvert();
      await answer(409, { error: reason, code: 'conversion_not_completed', runningAsPreviousOwner: true });

      expect(await screen.findByText(reason)).toBeTruthy();
      expect(screen.getByText(STILL_PERSONAL)).toBeTruthy();
    });

    it('conversion not completed, not running again: also says it is paused and must be resumed by hand', async () => {
      const region = await answerNotCompleted({ runningAsPreviousOwner: false });

      expect(screen.getByText(STILL_PERSONAL)).toBeTruthy();
      expect(screen.getByText(REASON)).toBeTruthy();
      expect(screen.getByText(PAUSED_NOTE)).toBeTruthy();
      expect(region.textContent).not.toMatch(/This request could not run|Nothing was changed/);
    });

    it.each([
      ['missing', {}],
      ['non-boolean', { runningAsPreviousOwner: 'false' }],
    ])('conversion not completed with a %s running flag: asks to check instead of claiming either state', async (_label, extra) => {
      await answerNotCompleted(extra);

      expect(screen.getByText(STILL_PERSONAL)).toBeTruthy();
      expect(screen.getByText(UNCONFIRMED_NOTE)).toBeTruthy();
      expect(screen.queryByText(PAUSED_NOTE)).toBeNull();
    });

    it('a 409 without a code keeps the generic conflict text', async () => {
      renderDialog();
      await clickConvert();
      await answer(409, { error: 'Conflict' });

      expect(await screen.findByText(CONFLICT_TITLE)).toBeTruthy();
      expect(screen.getByText('Nothing was changed by this request. Check the session and try again. (Conflict)')).toBeTruthy();
    });

    it('rolled-back: not converted, the session keeps running as before, wakeups still reported', async () => {
      renderDialog();
      await clickConvert();
      await answer(500, {
        outcome: 'rolled-back',
        ...session,
        ...report,
        cancelledWakeups: [wakeup],
        message: 'Resume failed',
      });

      expect(
        await screen.findByText('The session was not converted. It keeps running as before.'),
      ).toBeTruthy();
      expect(screen.getByText('Resume failed')).toBeTruthy();
      expect(screen.getByText('gh pr checks 12')).toBeTruthy();
    });

    it('rolled-back-paused: reverted, session paused', async () => {
      renderDialog();
      await clickConvert();
      await answer(500, { outcome: 'rolled-back-paused', ...report, message: 'Second resume failed' });

      expect(
        await screen.findByText('The conversion failed and was reverted, but the session is paused.'),
      ).toBeTruthy();
    });

    it('rollback-failed: left paused under the shared account', async () => {
      renderDialog();
      await clickConvert();
      await answer(500, { outcome: 'rollback-failed', ...report, message: 'Could not write back' });

      expect(
        await screen.findByText(
          'The conversion failed and could not be reverted. The session is left paused under the shared account team-shared.',
        ),
      ).toBeTruthy();
    });

    it('a transport failure says the outcome is unknown, never "not converted", then reports the real owner', async () => {
      renderDialog();
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });

      expect(
        await screen.findByText('The connection was lost, so it is not known whether the session was converted.'),
      ).toBeTruthy();
      expect(screen.queryByText('The session was not converted.')).toBeNull();

      // The dialog reads the session again; it turns out the server did convert it.
      await waitFor(() => expect(pending.length).toBe(2));
      await act(async () => {
        pending[1].respond(200, session);
      });
      expect(await screen.findByText('The session now runs as team-shared.')).toBeTruthy();
    });

    it('after a transport failure, a session still personal is reported as not yet confirmed, not as not converted', async () => {
      renderDialog();
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(2));
      const personal = completeWireBody({
        session: { type: 'worktree', id: 'session-1', isShared: false, repositoryId: 'repo-1', repositoryName: 'repo', worktreeId: 'feat/x', isMainWorktree: false },
      });
      await act(async () => {
        pending[1].respond(200, personal);
      });
      // A snapshot taken while the conversion may still be running proves nothing.
      expect(await screen.findByText(/still a personal session at this moment/)).toBeTruthy();
      expect(screen.getByText(/may still be finishing/)).toBeTruthy();
      expect(screen.queryByText('The session was not converted.')).toBeNull();
      expect(screen.getByText('The connection was lost, so it is not known whether the session was converted.')).toBeTruthy();
    });

    it('after a transport failure whose follow-up read also fails, the owner stays unverified', async () => {
      renderDialog();
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(2));
      await act(async () => {
        pending[1].fail(new TypeError('Failed to fetch'));
      });
      expect(await screen.findByText(/The current owner could not be read/)).toBeTruthy();
    });

    it('a read started by an earlier submission that finishes late does not overwrite the later submission\'s result', async () => {
      renderDialog();
      // Submission 1: transport failure, its ownership read stays pending.
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(2)); // read 1

      // Close and submit again while read 1 is still pending.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      });
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(3));
      await act(async () => {
        pending[2].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(4)); // read 2

      // Read 2 (newer) says shared; then the stale read 1 says personal.
      await act(async () => {
        pending[3].respond(200, session);
      });
      expect(await screen.findByText('The session now runs as team-shared.')).toBeTruthy();
      const personal = completeWireBody({
        session: { type: 'worktree', id: 'session-1', isShared: false, repositoryId: 'repo-1', repositoryName: 'repo', worktreeId: 'feat/x', isMainWorktree: false },
      });
      await act(async () => {
        pending[1].respond(200, personal);
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(screen.getByText('The session now runs as team-shared.')).toBeTruthy();
      expect(screen.queryByText(/still a personal session at this moment/)).toBeNull();
    });

    function listKeysInvalidated(invalidate: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }) {
      return invalidate.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown } | undefined)?.queryKey));
    }

    it('a read that finishes after the dialog was closed neither shows a result nor refreshes the lists', async () => {
      const { invalidate } = renderDialog();
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(2));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      });
      await act(async () => {
        pending[1].respond(200, session);
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(screen.queryByText('The session now runs as team-shared.')).toBeNull();
      expect(listKeysInvalidated(invalidate)).not.toContain(JSON.stringify(artifactKeys.list()));
    });

    it('a read that finishes after the dialog was unmounted does not refresh the lists', async () => {
      const { invalidate, unmount } = renderDialog();
      await clickConvert();
      await waitFor(() => expect(pending.length).toBe(1));
      await act(async () => {
        pending[0].fail(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(pending.length).toBe(2));
      unmount();
      await act(async () => {
        pending[1].respond(200, session);
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(listKeysInvalidated(invalidate)).not.toContain(JSON.stringify(artifactKeys.list()));
      expect(listKeysInvalidated(invalidate)).not.toContain(JSON.stringify(bookmarkKeys.list()));
    });

    it('an explicit server rejection keeps saying the session was not converted (no ownership lookup)', async () => {
      renderDialog();
      await clickConvert();
      await answer(403, { error: 'Only the session owner can convert it' });
      expect(await screen.findByText('The session was not converted.')).toBeTruthy();
      expect(pending.length).toBe(1);
    });

    const UNKNOWN_RESPONSE = 'The server\u2019s answer could not be used, so it is not known whether the session was converted.';

    it('a 500 without an outcome body is an unknown outcome, then the session is read again', async () => {
      renderDialog();
      await clickConvert();
      await answer(500, { error: 'Internal error' });

      expect(await screen.findByText(UNKNOWN_RESPONSE)).toBeTruthy();
      expect(screen.queryByText('The session was not converted.')).toBeNull();
      await waitFor(() => expect(pending.length).toBe(2));
      await act(async () => {
        pending[1].respond(200, session);
      });
      expect(await screen.findByText('The session now runs as team-shared.')).toBeTruthy();
    });

    it('a 502 from a proxy is an unknown outcome too', async () => {
      renderDialog();
      await clickConvert();
      await answer(502, 'Bad gateway');

      expect(await screen.findByText(UNKNOWN_RESPONSE)).toBeTruthy();
      await waitFor(() => expect(pending.length).toBe(2));
    });

    it('a 200 whose body is not a recognised outcome is an unknown outcome, then the session is read again', async () => {
      renderDialog();
      await clickConvert();
      await answer(200, { success: true });

      expect(await screen.findByText(UNKNOWN_RESPONSE)).toBeTruthy();
      expect(screen.queryByText('The session was not converted.')).toBeNull();
      await waitFor(() => expect(pending.length).toBe(2));
      await act(async () => {
        pending[1].respond(200, session);
      });
      expect(await screen.findByText('The session now runs as team-shared.')).toBeTruthy();
    });

    it('shows each outcome with a different headline', async () => {
      const headlines = new Set<string>();
      const cases: Array<[number, Record<string, unknown>]> = [
        [200, { outcome: 'converted', ...session, ...report }],
        [200, { outcome: 'converted-handoff-pending', ...session, ...report, message: 'm' }],
        [500, { outcome: 'rolled-back', ...session, ...report, message: 'm' }],
        [500, { outcome: 'rolled-back-paused', ...report, message: 'm' }],
        [500, { outcome: 'rollback-failed', ...report, message: 'm' }],
        [409, { error: 'm', code: 'session_already_shared' }],
        [409, { error: 'm', code: 'session_conversion_conflict' }],
        [403, { error: 'm' }],
      ];
      for (const [status, body] of cases) {
        renderDialog();
        await clickConvert();
        await answer(status, body);
        const region = await screen.findByRole('status');
        headlines.add(region.querySelector('p')?.textContent ?? '');
        cleanup();
        pending = [];
      }
      expect(headlines.size).toBe(cases.length);
    });
  });

  describe('with an agent worker (prepare)', () => {
    const HEADING = 'The agent could not be asked to prepare';
    const entry = {
      startedAt: '2026-01-02T00:00:00Z',
      workerId: 'w1',
      wakeupCount: 0,
      runProcessCount: 0,
      ready: false,
    };

    it('confirming asks the agent to prepare, not to convert, and closes the dialog', async () => {
      const { onOpenChange } = renderDialog({ hasAgentWorker: true });
      await clickConvert();
      const [input] = mockFetch.mock.calls[0];
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toContain('/api/sessions/session-1/convert-to-shared/prepare');
      expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
      expect(onOpenChange).not.toHaveBeenCalled();

      await answer(200, { prepareForConversion: entry });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    const AGENT_SENTENCE =
      'The agent is first asked to stop background processes and delete conditional wakeups. You can cancel before converting.';

    const WAKEUP_BULLET = 'Conditional wakeups are cancelled and must be created again.';

    it('says that the agent is asked first, in place of the wakeup bullet, only with an agent worker', () => {
      renderDialog({ hasAgentWorker: true });
      expect(screen.getByText(AGENT_SENTENCE)).toBeTruthy();
      expect(screen.queryByText(WAKEUP_BULLET)).toBeNull();
      cleanup();
      renderDialog();
      expect(screen.queryByText(AGENT_SENTENCE)).toBeNull();
      expect(screen.getByText(WAKEUP_BULLET)).toBeTruthy();
    });

    it('a null answer keeps the dialog open in its no-agent form, and the second confirm converts', async () => {
      const { onOpenChange } = renderDialog({ hasAgentWorker: true });
      const urls = () =>
        mockFetch.mock.calls.map(([input]) =>
          input instanceof Request ? input.url : String(input),
        );

      await clickConvert();
      await answer(200, { prepareForConversion: null });
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.queryByText(AGENT_SENTENCE)).toBeNull();
      expect(screen.getByText('Conditional wakeups are cancelled and must be created again.')).toBeTruthy();
      expect(urls()).toHaveLength(1);
      expect(urls()[0].endsWith('/convert-to-shared/prepare')).toBe(true);

      await clickConvert();
      expect(urls()).toHaveLength(2);
      expect(urls()[1].endsWith('/convert-to-shared')).toBe(true);
      await answer(200, { outcome: 'converted', ...session, ...report });
      expect(await screen.findByText('Converted. This session now runs as team-shared.')).toBeTruthy();
    });

    it('sends prepare once for a double click', async () => {
      renderDialog({ hasAgentWorker: true });
      const confirm = screen.getByRole('button', { name: 'Convert to shared session' });
      await act(async () => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await answer(200, { prepareForConversion: entry });
    });

    it('conversion_prepare_failed: its own heading and the server reason, with no conversion text', async () => {
      const { onOpenChange } = renderDialog({ hasAgentWorker: true });
      await clickConvert();
      await answer(409, { error: 'the worker is not running', code: 'conversion_prepare_failed' });

      const region = await screen.findByRole('status');
      expect(region.textContent).toBe(`${HEADING}the worker is not running`);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it('a static refusal reads as the conversion\u2019s refusal', async () => {
      renderDialog({ hasAgentWorker: true });
      await clickConvert();
      await answer(400, { error: 'resume the session first' });

      expect(await screen.findByText('The session was not converted.')).toBeTruthy();
      expect(screen.getByText('resume the session first')).toBeTruthy();
      expect(screen.queryByText(HEADING)).toBeNull();
    });

    it('a 409 conflict keeps the existing conflict text', async () => {
      renderDialog({ hasAgentWorker: true });
      await clickConvert();
      await answer(409, { error: 'busy', code: 'session_conversion_conflict' });

      expect(await screen.findByText('This request could not run because of another request.')).toBeTruthy();
    });
  });
});
