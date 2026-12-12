import { describe, it, expect, mock, beforeEach, afterEach, afterAll, spyOn } from 'bun:test';
import { screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import { renderWithRouter } from '../../../test/renderWithRouter';
import { SessionPage } from '../SessionPage';
import {
  SessionStopTasksContext,
  SessionDataContext,
  WorktreeDeletionTasksContext,
} from '../../../contexts/root-contexts';
import type { UseSessionStopTasksReturn } from '../../../hooks/useSessionStopTasks';
import type { UseWorktreeDeletionTasksReturn } from '../../../hooks/useWorktreeDeletionTasks';
import { _reset as resetWebSocket } from '../../../lib/app-websocket';
import { installMockWebSocket, MockWebSocket } from '../../../test/mock-websocket';
import { completeWireBody } from '../../../test/wire-fixtures';
import { setCurrentUser, _reset as resetAuth } from '../../../lib/auth';
import { waitForAbsent } from '../../../test/waitForAbsent';

/**
 * The convert-to-shared dialog is opened from the session settings menu, but a
 * conversion pauses and resumes the session within a fraction of a second, and
 * the session page replaces its whole body with the paused state in between.
 * This renders the REAL SessionPage and drives the real app WebSocket parse
 * path (session-paused, then session-resumed) while the convert request is in
 * flight: the same dialog must still be open, showing its result, afterwards.
 *
 * Reach, measured against the current code: rendering the dialog inside
 * SessionSettings (the shape before this change) fails the two tests of the
 * "mid-request" describe.
 */
const originalFetch = globalThis.fetch;
const mockFetch = mock((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(new Response()));
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} }) as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const OWNER = { id: 'user-1', username: 'alice', homeDir: '/home/alice' };

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(completeWireBody(data)), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function worktreeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-1',
    type: 'worktree',
    repositoryId: 'repo-1',
    repositoryName: 'my-repo',
    worktreeId: 'feat/x',
    isMainWorktree: false,
    locationPath: '/tmp/x',
    title: 'My session',
    status: 'active',
    activationState: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    workers: [],
    isShared: false,
    prepareForConversion: null,
    createdBy: 'user-1',
    ...overrides,
  };
}

let finishConvert: ((status: number, body: unknown) => void) | null = null;
let convertRequests = 0;

function routeFetch() {
  mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/convert-to-shared') && (init?.method ?? 'GET') === 'POST') {
      convertRequests += 1;
      return new Promise<Response>((resolve) => {
        finishConvert = (status, body) => resolve(jsonResponse(body, status));
      });
    }
    if (url.includes('/api/repositories')) {
      return Promise.resolve(jsonResponse({ repositories: [{ id: 'repo-1', sharedAccountUsername: 'team-shared' }] }));
    }
    if (url.includes('/memo')) return Promise.resolve(jsonResponse({ content: '' }));
    if (url.includes('/artifacts')) return Promise.resolve(jsonResponse({ artifacts: [] }));
    if (url.includes('/bookmarks')) return Promise.resolve(jsonResponse({ bookmarks: [] }));
    if (url.includes('/pr-link')) return Promise.resolve(jsonResponse({ prUrl: null, branchName: '', orgRepo: null }));
    if (url.includes('/api/agents')) return Promise.resolve(jsonResponse({ agents: [] }));
    if (url.includes('/api/embedded-agents')) return Promise.resolve(jsonResponse({ embeddedAgents: [] }));
    if (url.includes('/api/sessions/session-1')) {
      return Promise.resolve(jsonResponse({ session: worktreeSession() }));
    }
    return Promise.resolve(jsonResponse({}, 404));
  });
}

const stopTasks: UseSessionStopTasksReturn = {
  tasks: [],
  addTask: () => false,
  removeTask: () => {},
  getTask: () => undefined,
  markAsFailed: () => {},
  markAsSucceeded: () => {},
  markAsPending: () => {},
  hookFailure: null,
  reportHookFailure: () => {},
  dismissHookFailure: () => {},
};

const deletionTasks: UseWorktreeDeletionTasksReturn = {
  tasks: [],
  addTask: () => {},
  removeTask: () => {},
  getTask: () => undefined,
  markAsFailed: () => {},
  handleWorktreeDeletionCompleted: () => {},
  handleWorktreeDeletionFailed: () => {},
};

function renderPage() {
  return renderWithRouter(
    <SessionDataContext.Provider value={{ sessions: [], wsInitialized: true, workerActivityStates: {} }}>
      <SessionStopTasksContext.Provider value={stopTasks}>
        <WorktreeDeletionTasksContext.Provider value={deletionTasks}>
          <SessionPage sessionId="session-1" />
        </WorktreeDeletionTasksContext.Provider>
      </SessionStopTasksContext.Provider>
    </SessionDataContext.Provider>,
  );
}

function sendAppMessage(message: unknown) {
  const appSocket = MockWebSocket.getInstances().find((ws) => ws.url.includes('/ws/app'));
  expect(appSocket).toBeDefined();
  act(() => {
    appSocket!.simulateOpen();
    appSocket!.simulateMessage(JSON.stringify(completeWireBody(message)));
  });
}

describe('SessionPage convert-to-shared dialog', () => {
  let restoreWebSocket: () => void;
  let originalLocation: Location;
  let spies: Array<{ mockRestore: () => void }>;

  beforeEach(() => {
    localStorage.clear();
    mockFetch.mockReset();
    convertRequests = 0;
    finishConvert = null;
    routeFetch();
    setCurrentUser(OWNER);
    originalLocation = window.location;
    restoreWebSocket = installMockWebSocket();
    Object.defineProperty(window, 'location', { value: { protocol: 'http:', host: 'localhost:3000' }, writable: true });
    spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
    resetWebSocket();
  });

  afterEach(() => {
    cleanup();
    restoreWebSocket();
    resetAuth();
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true });
    spies.forEach((s) => s.mockRestore());
  });

  async function openDialogAndConvert() {
    await renderPage();
    const settings = await waitFor(() => screen.getByTitle('Session settings'));
    await act(async () => {
      fireEvent.click(settings);
    });
    // The repositories query runs once the session loads; the item appears when it settles.
    const item = await waitFor(() => screen.getByText('Convert to shared session...'));
    await act(async () => {
      fireEvent.click(item);
    });
    await waitFor(() => expect(screen.getByText('Every team member will be able to operate the session.')).toBeTruthy());
    expect(screen.getByText('team-shared')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Convert to shared session' }));
    });
    await waitFor(() => expect(convertRequests).toBe(1));
  }

  const pausedSession = () =>
    worktreeSession({ status: 'inactive', activationState: 'hibernated', pausedAt: '2026-01-02T00:00:00.000Z', isShared: false });
  const resumedShared = () => worktreeSession({ isShared: true, createdBy: 'shared-user' });

  describe('mid-request (the session passes through the paused page state)', () => {
    it('the same dialog stays open and shows the result with the cancelled wakeups', async () => {
      await openDialogAndConvert();

      sendAppMessage({ type: 'session-paused', session: pausedSession() });
      await waitFor(() => expect(screen.getByText('Session Paused')).toBeTruthy());
      sendAppMessage({ type: 'session-resumed', session: resumedShared(), activityStates: [] });
      await waitForAbsent(() => screen.queryByText('Session Paused'));

      // Still the in-flight dialog: its button reads "Converting..." and is disabled.
      expect((screen.getByRole('button', { name: 'Converting...' }) as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        finishConvert!(200, {
          outcome: 'converted',
          session: resumedShared(),
          cancelledWakeups: [
            {
              id: 'wake-1',
              sessionId: 'session-1',
              workerId: 'w1',
              intervalSeconds: 60,
              conditionScript: 'gh pr checks 12',
              onTrueMessage: 'done',
              createdAt: '2026-01-01T00:00:00Z',
              checkCount: 0,
              status: 'active',
            },
          ],
          movedArtifactIds: [],
          movedBookmarkIds: [],
          handoffWorkerId: null,
        });
      });

      expect(await screen.findByText('Converted. This session now runs as team-shared.')).toBeTruthy();
      expect(screen.getByText('gh pr checks 12')).toBeTruthy();
      expect(convertRequests).toBe(1);
    });

    it('cannot be sent twice while paused and resumed underneath it', async () => {
      await openDialogAndConvert();
      sendAppMessage({ type: 'session-paused', session: pausedSession() });
      sendAppMessage({ type: 'session-resumed', session: resumedShared(), activityStates: [] });

      const button = await screen.findByRole('button', { name: 'Converting...' });
      await act(async () => {
        fireEvent.click(button);
      });
      expect(convertRequests).toBe(1);

      await act(async () => {
        finishConvert!(200, {
          outcome: 'converted',
          session: resumedShared(),
          cancelledWakeups: [],
          movedArtifactIds: [],
          movedBookmarkIds: [],
          handoffWorkerId: null,
        });
      });
      expect(await screen.findByText('No conditional wakeups were cancelled.')).toBeTruthy();
    });
  });

  it('a conversion that did not complete shows its reason, and the session stays personal', async () => {
    await openDialogAndConvert();
    // The server pauses the session and resumes it as its previous owner.
    sendAppMessage({ type: 'session-paused', session: pausedSession() });
    sendAppMessage({ type: 'session-resumed', session: worktreeSession(), activityStates: [] });
    await act(async () => {
      finishConvert!(409, {
        error: 'The conversation could not be carried over (the copy timed out).',
        code: 'conversion_not_completed',
        runningAsPreviousOwner: true,
      });
    });
    expect(await screen.findByText(/the copy timed out/)).toBeTruthy();
    expect(screen.getByText('The conversion did not complete. The session is still a personal session.')).toBeTruthy();
    expect(screen.queryByText('Another request changed this session at the same time.')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    });
    await waitForAbsent(() => screen.queryByText('Every team member will be able to operate the session.'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Session settings'));
    });
    // Offered only for a session that is not shared.
    expect(await screen.findByText('Convert to shared session...')).toBeTruthy();
  });

  it('Close dismisses the result dialog', async () => {
    await openDialogAndConvert();
    await act(async () => {
      finishConvert!(500, {
        outcome: 'rolled-back-paused',
        cancelledWakeups: [],
        movedArtifactIds: [],
        movedBookmarkIds: [],
        handoffWorkerId: null,
        message: 'second resume failed',
      });
    });
    await screen.findByText('The conversion failed and was reverted, but the session is paused.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    });
    await waitForAbsent(() => screen.queryByText('Every team member will be able to operate the session.'));
  });
});
