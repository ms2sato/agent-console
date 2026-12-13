import { describe, it, expect, mock, beforeEach, afterEach, afterAll } from 'bun:test';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentActivityState, PrepareForConversion, Session } from '@agent-console/shared';
import { ConversionPrepareBanner } from '../ConversionPrepareBanner';
import { useBannerConversion } from '../hooks/useBannerConversion';
import { setCurrentUser, _reset as resetAuth } from '../../../lib/auth';
import { completeWireBody } from '../../../test/wire-fixtures';

// NOTE: This test injects `prepareForConversion` directly into the session prop
// and DOES NOT exercise the WebSocket/valibot parse path. The wire path is
// covered in SessionPage.convert-to-shared.test.tsx and packages/integration/src/.

const originalFetch = globalThis.fetch;

interface PendingRequest {
  method: string;
  url: string;
  respond: (status: number, body: unknown) => void;
}
let pending: PendingRequest[] = [];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(completeWireBody(body)), { status, headers: { 'Content-Type': 'application/json' } });

const mockFetch = mock((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes('/api/repositories')) {
    return Promise.resolve(json(200, { repositories: [{ id: 'repo-1', sharedAccountUsername: 'team-shared' }] }));
  }
  return new Promise<Response>((resolve) => {
    pending.push({ method: init?.method ?? 'GET', url, respond: (status, body) => resolve(json(status, body)) });
  });
});
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} }) as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  setCurrentUser({ id: 'user-1', username: 'alice', homeDir: '/home/alice' });
});

afterEach(() => {
  cleanup();
  resetAuth();
  mockFetch.mockClear();
  pending = [];
});

const entry = (overrides: Partial<PrepareForConversion> = {}): PrepareForConversion => ({
  startedAt: '2026-01-01T00:00:00Z',
  workerId: 'w1',
  wakeupCount: 2,
  runProcessCount: 1,
  ready: false,
  ...overrides,
});

const sessionWith = (
  prepareForConversion: PrepareForConversion | null,
  overrides: Partial<Pick<Session, 'createdBy' | 'isShared'>> = {},
): Session => ({
  id: 'session-1',
  type: 'worktree',
  repositoryId: 'repo-1',
  repositoryName: 'repo',
  worktreeId: 'feat/x',
  isMainWorktree: false,
  locationPath: '/tmp/session-1',
  status: 'active',
  activationState: 'running',
  createdAt: '2026-01-01T00:00:00Z',
  workers: [],
  isShared: false,
  recoveryState: 'healthy',
  createdBy: 'user-1',
  prepareForConversion,
  ...overrides,
});

function Harness({ session, activity }: { session: Session; activity: Record<string, AgentActivityState> }) {
  const conversion = useBannerConversion('session-1');
  return <ConversionPrepareBanner session={session} workerActivityStates={activity} conversion={conversion} />;
}

function renderBanner(session: Session, activity: Record<string, AgentActivityState> = { w1: 'active' }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = (next: Session) => (
    <QueryClientProvider client={queryClient}>
      <Harness session={next} activity={activity} />
    </QueryClientProvider>
  );
  const view = render(element(session));
  return { ...view, update: (next: Session) => view.rerender(element(next)) };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const queryButton = (name: string) => screen.queryByRole('button', { name });
const WAITING = 'Waiting for the agent to finish preparing.';
const REMIND = 'Ask the agent again';

async function click(name: string) {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

async function answer(status: number, body: unknown) {
  await waitFor(() => expect(pending.length).toBeGreaterThan(0));
  await act(async () => {
    pending[pending.length - 1].respond(status, body);
  });
}

/** Convert and Cancel appear once the repository (and its shared account) is read. */
const actionsShown = () => screen.findByRole('button', { name: 'Convert' });

describe('ConversionPrepareBanner', () => {
  describe('content', () => {
    it('renders nothing without a prepare entry', () => {
      const { container } = renderBanner(sessionWith(null));
      expect(container.textContent).toBe('');
    });

    it('shows the request, the activity state, both counts and the waiting sentence', async () => {
      const { container } = renderBanner(sessionWith(entry()));
      await actionsShown();
      expect(screen.getByText('The agent was asked to prepare for the conversion.')).toBeTruthy();
      expect(screen.getByText('Agent: Working...')).toBeTruthy();
      expect(screen.getByText('Conditional wakeups: 2')).toBeTruthy();
      expect(screen.getByText('Background processes: 1')).toBeTruthy();
      expect(screen.getByText(WAITING)).toBeTruthy();
      expect(container.textContent).not.toMatch(/send it any message/);
      expect(screen.queryByText('Ready to convert.')).toBeNull();
    });

    it('Convert is disabled until ready, and ready removes the waiting sentence and the remind button', async () => {
      const { update } = renderBanner(sessionWith(entry()));
      await actionsShown();
      expect(button('Convert').disabled).toBe(true);
      expect(button('Cancel').disabled).toBe(false);

      update(sessionWith(entry({ ready: true, wakeupCount: 0, runProcessCount: 0 })));

      expect(button('Convert').disabled).toBe(false);
      expect(screen.getByText('Ready to convert.')).toBeTruthy();
      expect(screen.queryByText(WAITING)).toBeNull();
      expect(queryButton(REMIND)).toBeNull();
    });

    it('a viewer who is not the owner sees the status without Convert, Cancel or the remind button', async () => {
      const { update } = renderBanner(sessionWith(entry(), { createdBy: 'someone-else' }));
      expect(screen.getByText('Conditional wakeups: 2')).toBeTruthy();
      expect(screen.getByText(WAITING)).toBeTruthy();
      expect(screen.queryAllByRole('button')).toHaveLength(0);

      update(sessionWith(entry({ ready: true }), { createdBy: 'someone-else' }));
      expect(screen.getByText('Ready to convert.')).toBeTruthy();
      expect(screen.queryAllByRole('button')).toHaveLength(0);
    });

    it.each([
      ['active', 'Agent: Working...'],
      ['idle', 'Agent: Idle'],
      ['asking', 'Agent: Waiting for input'],
    ] as const)('maps the activity state %s of the prepared worker to "%s"', (state, line) => {
      renderBanner(sessionWith(entry()), { w1: state });
      expect(screen.getByText(line)).toBeTruthy();
    });

    it.each([
      ['unknown', { w1: 'unknown' }],
      ['not reported', {}],
      ['reported only for another worker', { w2: 'active' }],
    ] as [string, Record<string, AgentActivityState>][])('hides the activity line when the state is %s', (_name, activity) => {
      const { container } = renderBanner(sessionWith(entry()), activity);
      expect(container.textContent).not.toContain('Agent:');
    });
  });

  describe('announcements', () => {
    const regions = (container: HTMLElement) => Array.from(container.querySelectorAll('[role="status"]'));

    it('"Ready to convert." appears in a live region that was already there, with no control inside', async () => {
      const { container, update } = renderBanner(sessionWith(entry()));
      await actionsShown();
      const before = regions(container);
      expect(before.map((region) => region.textContent)).toEqual(['', '']);

      update(sessionWith(entry({ ready: true })));

      const ready = before.find((region) => region.textContent === 'Ready to convert.');
      expect(ready?.isConnected).toBe(true);
      expect(container.querySelector('[role="status"] button')).toBeNull();
    });

    it('"Converting..." appears in a live region that was already there', async () => {
      const { container } = renderBanner(sessionWith(entry({ ready: true })));
      await actionsShown();
      const before = regions(container);

      await click('Convert');

      const converting = before.find((region) => region.textContent === 'Converting...');
      expect(converting?.isConnected).toBe(true);
      await answer(403, { error: 'no', code: 'forbidden' });
    });
  });

  describe('Ask the agent again', () => {
    it('calls remind, and is disabled while that request is pending', async () => {
      renderBanner(sessionWith(entry()));
      await actionsShown();
      await click(REMIND);
      expect(pending.length).toBe(1);
      expect(pending[0].method).toBe('POST');
      expect(pending[0].url).toContain('/api/sessions/session-1/convert-to-shared/prepare/remind');
      expect(button(REMIND).disabled).toBe(true);

      await answer(200, { prepareForConversion: entry() });
      expect(button(REMIND).disabled).toBe(false);
    });

    it('shows the reason when the reminder fails', async () => {
      renderBanner(sessionWith(entry()));
      await actionsShown();
      await click(REMIND);
      await answer(409, { error: 'the worker is not running', code: 'conversion_prepare_failed' });
      expect(screen.getByRole('alert').textContent).toBe('the worker is not running');
      expect(button(REMIND).disabled).toBe(false);
    });
  });

  describe('Cancel', () => {
    it('deletes the prepare', async () => {
      renderBanner(sessionWith(entry()));
      await actionsShown();
      await click('Cancel');
      expect(pending[0].method).toBe('DELETE');
      expect(pending[0].url).toContain('/api/sessions/session-1/convert-to-shared/prepare');
      expect(button('Cancel').disabled).toBe(true);
      await answer(200, { prepareForConversion: null });
    });

    it('shows the reason when it is refused', async () => {
      renderBanner(sessionWith(entry()));
      await actionsShown();
      await click('Cancel');
      await answer(409, { error: 'a prepare is already in progress', code: 'session_conversion_conflict' });
      expect(screen.getByRole('alert').textContent).toBe('a prepare is already in progress');
    });
  });

  describe('Convert', () => {
    async function startConvert() {
      const view = renderBanner(sessionWith(entry({ ready: true })));
      await actionsShown();
      await click('Convert');
      expect(pending[0].url).toContain('/api/sessions/session-1/convert-to-shared');
      return view;
    }

    it('shows one in-progress state, with no Cancel, while the request is pending', async () => {
      const { container } = await startConvert();
      expect(container.textContent).toBe('Converting...');
      expect(screen.queryAllByRole('button')).toHaveLength(0);
      await answer(403, { error: 'no', code: 'forbidden' });
    });

    it('after a refusal before the pause the banner stays, with the reason', async () => {
      await startConvert();
      await answer(409, {
        error: 'A conditional wakeup exists',
        code: 'conversion_not_completed',
        runningAsPreviousOwner: true,
      });
      expect(screen.getByText('The conversion did not complete. The session is still a personal session.')).toBeTruthy();
      expect(screen.getByText('A conditional wakeup exists')).toBeTruthy();
      expect(screen.getByText('Conditional wakeups: 2')).toBeTruthy();
      expect(button('Convert').disabled).toBe(false);
      expect(queryButton('Close')).toBeNull();
    });

    it('shows the outcome after the server removed the entry, and Close dismisses it', async () => {
      const { update, container } = await startConvert();
      update(sessionWith(null, { isShared: true }));
      await answer(200, {
        outcome: 'converted',
        session: { id: 'session-1', type: 'worktree', isShared: true },
        cancelledWakeups: [],
        movedArtifactIds: [],
        movedBookmarkIds: [],
        handoffWorkerId: null,
      });
      expect(await screen.findByText('Converted. This session now runs as team-shared.')).toBeTruthy();
      await click('Close');
      expect(container.textContent).toBe('');
    });

    it('an answer for an earlier prepare does not hide a new one', async () => {
      const { update } = await startConvert();
      update(sessionWith(null));
      await answer(500, {
        outcome: 'rolled-back-paused',
        cancelledWakeups: [],
        movedArtifactIds: [],
        movedBookmarkIds: [],
        handoffWorkerId: null,
        message: 'second resume failed',
      });
      await screen.findByText('The conversion failed and was reverted, but the session is paused.');

      update(sessionWith(entry({ startedAt: '2026-01-02T00:00:00Z' })));

      expect(screen.queryByText('The conversion failed and was reverted, but the session is paused.')).toBeNull();
      expect(screen.getByText(WAITING)).toBeTruthy();
    });
  });
});
