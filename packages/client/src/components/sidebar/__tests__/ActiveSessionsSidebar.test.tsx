import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { renderWithRouter } from '../../../test/renderWithRouter';
import { waitForAbsent } from '../../../test/waitForAbsent';
import { ActiveSessionsSidebar, formatRestartMessage } from '../ActiveSessionsSidebar';
import { MANAGED_SESSION_DELETE_NOTICE } from '../../sessions/ManagedSessionNotice';
import { QUICK_SESSIONS_GROUP_KEY } from '../group-sessions-by-repository';
import {
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
} from '../../../hooks/useSidebarState';
import type { SessionWithActivity } from '../../../hooks/useActiveSessionsWithActivity';
import { useSessionViewMode } from '../../../hooks/useSessionViewMode';
import { useRepositoryRegistrySync } from '../../../hooks/useRepositoryRegistrySync';
import { resumeSession } from '../../../lib/api';
import { setAuthMode, setCurrentUser, setSharedAccountsAvailable, _reset as resetAuth } from '../../../lib/auth';
import { repositoryKeys } from '../../../lib/query-keys';
import { SessionStopTasksContext } from '../../../contexts/root-contexts';
import type { UseSessionStopTasksReturn } from '../../../hooks/useSessionStopTasks';
import { _reset as resetWebSocket } from '../../../lib/app-websocket';
import { MockWebSocket, installMockWebSocket } from '../../../test/mock-websocket';
import type { AgentActivityState, WorktreeSession, QuickSession, Session, Repository, RestartAllAgentsResponse } from '@agent-console/shared';
import { completeWireBody } from '../../../test/wire-fixtures';

// --- Global fetch mock (Issue #1643 PR-2) ---
//
// ActiveSessionsSidebar now always issues a `GET /api/repositories` query
// (to know each repository's designated set of Orchestrator sessions for the
// flag control), so every test in this file needs a fetch stub even when it does
// not itself exercise the flag control. `repositoriesResponse` lets
// individual tests configure the repositories list; `orchestratorDesignationCalls`
// records POST/DELETE calls to the raise/clear endpoint so click-behavior
// tests can assert on them without their own bespoke fetch mock.
const originalGlobalFetch = globalThis.fetch;
let repositoriesResponse: { repositories: Repository[] } = { repositories: [] };
let orchestratorDesignationCalls: Array<{ method: string; sessionId: string }> = [];
let resumeRefusal: { error: string; code: string } | null = null;

function installGlobalFetchMock() {
  globalThis.fetch = Object.assign(
    mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
      if (url.includes('/api/repositories') && method === 'GET') {
        return new Response(JSON.stringify(completeWireBody(repositoriesResponse)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (resumeRefusal && method === 'POST' && /\/api\/sessions\/[^/]+\/resume$/.test(url)) {
        return new Response(JSON.stringify(resumeRefusal), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      const orchestratorMatch = url.match(/\/api\/sessions\/([^/]+)\/orchestrator-designation$/);
      if (orchestratorMatch && (method === 'POST' || method === 'DELETE')) {
        orchestratorDesignationCalls.push({ method, sessionId: orchestratorMatch[1] });
        const body =
          method === 'POST'
            ? { repositoryId: 'repo-1', orchestratorSessionIds: [orchestratorMatch[1]] }
            : { repositoryId: 'repo-1', removed: true, orchestratorSessionIds: [] };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
    { preconnect: () => {} }
  ) as typeof fetch;
}

// Helper to create mock worktree session
function createMockWorktreeSession(
  overrides: Partial<Omit<WorktreeSession, 'type'>> = {}
): WorktreeSession {
  return {
    id: `session-${Math.random().toString(36).slice(2)}`,
    type: 'worktree' as const,
    repositoryId: 'repo-1',
    repositoryName: 'my-repo',
    worktreeId: 'wt-1',
    isMainWorktree: false,
    locationPath: '/path/to/worktree',
    title: 'test-branch',
    status: 'active' as const,
    activationState: 'running' as const,
    createdAt: new Date().toISOString(),
    workers: [],
    isShared: false,
    prepareForConversion: null,
    recoveryState: 'healthy',
    ...overrides,
  };
}

// Helper to create mock quick session
function createMockQuickSession(
  overrides: Partial<Omit<QuickSession, 'type'>> = {}
): QuickSession {
  return {
    id: `session-${Math.random().toString(36).slice(2)}`,
    type: 'quick' as const,
    locationPath: '/some/path',
    status: 'active' as const,
    activationState: 'running' as const,
    createdAt: new Date().toISOString(),
    workers: [],
    isShared: false,
    prepareForConversion: null,
    recoveryState: 'healthy',
    ...overrides,
  };
}

// Helper to create SessionWithActivity
function createSessionWithActivity(
  session: SessionWithActivity['session'],
  activityState: AgentActivityState = 'idle'
): SessionWithActivity {
  return { session, activityState };
}

// Mounts the app-wide repository registry sync hook (normally mounted in
// routes/__root.tsx) alongside the sidebar under the same QueryClient, so a
// test can exercise the errored-query-repair path (Issue #1700) without
// re-implementing the WS-driven cache write.
function RepositoryRegistrySyncMounter() {
  useRepositoryRegistrySync();
  return null;
}

// Snapshot of every rendered Orchestrator flag as `testid -> lit`, in DOM
// order. The two WS-relight tests below poll on this inside `waitFor`
// instead of asserting element identity, and the reason is a measurement,
// not style: a FAILING `expect(elementA).toBe(elementB)` inside this
// rendered tree costs ~3236 ms of SYNCHRONOUS work (bun's expect formats
// both happy-dom elements -- React fiber and props references included --
// for the failure message; 167 ms even for two bare buttons in an empty
// document). A `waitFor` whose first pass fails through such an assertion
// therefore blocks the event loop for ~3 s before its second pass can even
// run, which is what pushed the stale-designation test past the 5000 ms cap
// under host load. Comparing strings makes every interim failure cost
// microseconds, so the wait scales with the DOM mutation, not with the
// diagnostics.
function orchestratorFlagStates(): Array<[string, string | null]> {
  return Array.from(document.querySelectorAll('[data-orchestrator-flag]')).map((el) => [
    el.getAttribute('data-testid') ?? '',
    el.getAttribute('data-orchestrator-flag-lit'),
  ]);
}

describe('ActiveSessionsSidebar', () => {
  let onToggle: ReturnType<typeof mock>;
  let onWidthChange: ReturnType<typeof mock>;

  const defaultProps = () => ({
    collapsed: false,
    onToggle,
    sessions: [] as SessionWithActivity[],
    width: SIDEBAR_DEFAULT_WIDTH,
    onWidthChange,
  });

  beforeEach(() => {
    onToggle = mock(() => {});
    onWidthChange = mock(() => {});
    resetAuth();
    repositoriesResponse = { repositories: [] };
    orchestratorDesignationCalls = [];
    resumeRefusal = null;
    installGlobalFetchMock();
  });

  afterEach(() => {
    cleanup();
    resetAuth();
    globalThis.fetch = originalGlobalFetch;
  });

  describe('Rendering', () => {
    it('should render "Active Sessions" header when expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      expect(screen.getByText('Active Sessions')).toBeTruthy();
    });

    it('should not show header text when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} />
      );

      expect(screen.queryByText('Active Sessions')).toBeNull();
    });

    it('should show "No active sessions" message when empty and expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      expect(screen.getByText('No active sessions')).toBeTruthy();
    });

    it('should not show empty message when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} />
      );

      expect(screen.queryByText('No active sessions')).toBeNull();
    });
  });

  describe('Session list', () => {
    it('should render session items', async () => {
      const sessions = [
        createSessionWithActivity(createMockWorktreeSession({ repositoryName: 'repo-a' }), 'idle'),
        createSessionWithActivity(createMockWorktreeSession({ repositoryName: 'repo-b' }), 'active'),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('repo-a')).toBeTruthy();
      expect(screen.getByText('repo-b')).toBeTruthy();
    });

    it('should display repository name and title for worktree sessions', async () => {
      const session = createMockWorktreeSession({
        repositoryName: 'my-repository',
        title: 'feature-branch',
      });
      const sessions = [createSessionWithActivity(session, 'idle')];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('my-repository')).toBeTruthy();
      expect(screen.getByText('feature-branch')).toBeTruthy();
    });

    it('should display "Quick Session" for quick sessions', async () => {
      const session = createMockQuickSession({ locationPath: '/Users/test/project' });
      const sessions = [createSessionWithActivity(session, 'idle')];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('Quick Session')).toBeTruthy();
      // Path is truncated: /Users/test/project -> ~/project
      expect(screen.getByText('~/project')).toBeTruthy();
    });

    it('should highlight active session matching current URL path', async () => {
      const session1 = createMockWorktreeSession({ id: 'session-1', repositoryName: 'repo-1' });
      const session2 = createMockWorktreeSession({ id: 'session-2', repositoryName: 'repo-2' });
      const sessions = [
        createSessionWithActivity(session1, 'idle'),
        createSessionWithActivity(session2, 'idle'),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />,
        '/sessions/session-1'
      );

      // Find the buttons for each session
      const buttons = screen.getAllByRole('button');
      // First button is toggle, rest are session items
      const sessionButtons = buttons.filter(btn =>
        btn.textContent?.includes('repo-1') || btn.textContent?.includes('repo-2')
      );

      // session-1 should have bg-slate-800 class (active)
      // session-2 should only have hover:bg-slate-800 (not active)
      const session1Button = sessionButtons.find(btn => btn.textContent?.includes('repo-1'));
      const session2Button = sessionButtons.find(btn => btn.textContent?.includes('repo-2'));

      // Active session has bg-slate-800 as a standalone class (not just in hover:)
      // Check by looking for the pattern " bg-slate-800" (with space before) or at the start
      const hasPermanentBgClass = (className: string | undefined) => {
        if (!className) return false;
        // Match bg-slate-800 that's not part of hover: or other pseudo-class
        return className.split(' ').includes('bg-slate-800');
      };

      expect(hasPermanentBgClass(session1Button?.className)).toBe(true);
      expect(hasPermanentBgClass(session2Button?.className)).toBe(false);
    });
  });

  describe('Toggle button', () => {
    it('should call onToggle when toggle button clicked', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const toggleButton = screen.getByTitle('Collapse sidebar');
      fireEvent.click(toggleButton);

      expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it('should show "Expand sidebar" title when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} />
      );

      expect(screen.getByTitle('Expand sidebar')).toBeTruthy();
    });

    it('should show "Collapse sidebar" title when expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      expect(screen.getByTitle('Collapse sidebar')).toBeTruthy();
    });
  });

  describe('Activity indicators', () => {
    it('should display activity indicator for each session', async () => {
      const sessions = [
        createSessionWithActivity(createMockWorktreeSession({ repositoryName: 'repo-a' }), 'idle'),
        createSessionWithActivity(createMockWorktreeSession({ repositoryName: 'repo-b' }), 'active'),
        createSessionWithActivity(createMockWorktreeSession({ repositoryName: 'repo-c' }), 'asking'),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      // ActivityIndicator has aria-label="Activity: {state}"
      const indicators = screen.getAllByLabelText(/^Activity:/);
      expect(indicators).toHaveLength(3);

      expect(screen.getByLabelText('Activity: idle')).toBeTruthy();
      expect(screen.getByLabelText('Activity: active')).toBeTruthy();
      expect(screen.getByLabelText('Activity: asking')).toBeTruthy();
    });

    it('should show tooltip with activity state label when collapsed', async () => {
      const session = createMockWorktreeSession({ repositoryName: 'my-repo', title: 'my-branch' });
      const sessions = [createSessionWithActivity(session, 'asking')];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} sessions={sessions} />
      );

      // In collapsed mode, button has title with full info including activity label
      const buttons = screen.getAllByRole('button');
      const sessionButton = buttons.find(btn =>
        btn.getAttribute('title')?.includes('Waiting for input')
      );

      expect(sessionButton).toBeTruthy();
      expect(sessionButton?.getAttribute('title')).toContain('my-repo / my-branch');
      expect(sessionButton?.getAttribute('title')).toContain('Waiting for input');
    });
  });

  describe('Width', () => {
    it('should use SIDEBAR_COLLAPSED_WIDTH when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} width={300} />
      );

      const sidebar = screen.getByRole('complementary', { name: 'Active sessions' });
      expect(sidebar.style.width).toBe(`${SIDEBAR_COLLAPSED_WIDTH}px`);
    });

    it('should use provided width when expanded', async () => {
      const customWidth = 280;
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} width={customWidth} />
      );

      const sidebar = screen.getByRole('complementary', { name: 'Active sessions' });
      expect(sidebar.style.width).toBe(`${customWidth}px`);
    });

    it('should have an explicit h-full class on the <aside> so it gets a bounded height even without a flex-row parent (Issue #1170)', async () => {
      // On desktop, the aside's height comes from `align-items: stretch` in
      // the parent flex row. On mobile, the aside is rendered inside a
      // non-flex-row drawer wrapper, so it needs its own explicit height to
      // bound the internal `overflow-y-auto` session list — otherwise the
      // list grows unbounded and long session lists get cut off.
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const sidebar = screen.getByRole('complementary', { name: 'Active sessions' });
      expect(sidebar.className.split(' ')).toContain('h-full');
    });
  });

  describe('Navigation', () => {
    it('should navigate to session page when session item clicked', async () => {
      const session = createMockWorktreeSession({ id: 'test-session-id', repositoryName: 'my-repo' });
      const sessions = [createSessionWithActivity(session, 'idle')];

      const { router } = await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const sessionButton = screen.getByText('my-repo').closest('button');
      fireEvent.click(sessionButton!);

      expect(router.state.location.pathname).toBe('/sessions/test-session-id');
    });
  });

  describe('Resize handle', () => {
    it('should show resize handle when expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const resizeHandle = screen.getByTitle('Drag to resize');
      expect(resizeHandle).toBeTruthy();
    });

    it('should not show resize handle when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} />
      );

      expect(screen.queryByTitle('Drag to resize')).toBeNull();
    });

    it('should hide resize handle when hideResizeHandle is true', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} hideResizeHandle />
      );
      expect(screen.queryByTitle('Drag to resize')).toBeNull();
    });
  });

  describe('ARIA attributes', () => {
    it('should have aria-label="Collapse sidebar" on toggle button when expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const toggleButton = screen.getByRole('button', { name: 'Collapse sidebar' });
      expect(toggleButton).toBeTruthy();
    });

    it('should have aria-label="Expand sidebar" on toggle button when collapsed', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} />
      );

      const toggleButton = screen.getByRole('button', { name: 'Expand sidebar' });
      expect(toggleButton).toBeTruthy();
    });

    it('should have aria-expanded={false} on paused sessions accordion button initially', async () => {
      const pausedSessions = [
        createMockWorktreeSession({ pausedAt: new Date().toISOString(), repositoryName: 'paused-repo' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      const pausedButton = screen.getByText('Paused').closest('button')!;
      expect(pausedButton.getAttribute('aria-expanded')).toBe('false');
    });

    it('should have aria-expanded={true} on paused sessions accordion button after clicking', async () => {
      const pausedSessions = [
        createMockWorktreeSession({ pausedAt: new Date().toISOString(), repositoryName: 'paused-repo' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      expect(pausedButton.getAttribute('aria-expanded')).toBe('true');
    });

    it('should have aria-controls on paused button matching id of paused list container', async () => {
      const pausedSessions = [
        createMockWorktreeSession({ pausedAt: new Date().toISOString(), repositoryName: 'paused-repo' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      const pausedButton = screen.getByText('Paused').closest('button')!;
      const controlsId = pausedButton.getAttribute('aria-controls');
      expect(controlsId).toBe('paused-sessions-list');

      // Verify the controlled element exists with that id
      const controlledElement = document.getElementById(controlsId!);
      expect(controlledElement).toBeTruthy();
    });
  });

  describe('Paused sessions', () => {
    function createPausedSession(overrides: Partial<Session> = {}): Session {
      return createMockWorktreeSession({
        pausedAt: new Date().toISOString(),
        ...overrides,
      });
    }

    it('should show paused section when pausedSessions is provided and not empty', async () => {
      const pausedSessions = [createPausedSession({ repositoryName: 'paused-repo' })];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      expect(screen.getByText('Paused')).toBeTruthy();
    });

    it('should not show paused section when pausedSessions is empty', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={[]} />
      );

      expect(screen.queryByText('Paused')).toBeNull();
    });

    it('should show paused count in header', async () => {
      const pausedSessions = [
        createPausedSession({ repositoryName: 'repo-1' }),
        createPausedSession({ repositoryName: 'repo-2' }),
        createPausedSession({ repositoryName: 'repo-3' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      // The count badge shows the number of paused sessions
      expect(screen.getByText('3')).toBeTruthy();
    });

    it('should sort paused sessions by pausedAt descending', async () => {
      const pausedSessions = [
        createPausedSession({
          id: 'oldest',
          repositoryName: 'repo-oldest',
          pausedAt: '2025-01-01T00:00:00Z',
        }),
        createPausedSession({
          id: 'newest',
          repositoryName: 'repo-newest',
          pausedAt: '2025-03-01T00:00:00Z',
        }),
        createPausedSession({
          id: 'middle',
          repositoryName: 'repo-middle',
          pausedAt: '2025-02-01T00:00:00Z',
        }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      // Click the "Paused" accordion to expand it
      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      // All three paused sessions should now be visible
      expect(screen.getByText('repo-oldest')).toBeTruthy();
      expect(screen.getByText('repo-newest')).toBeTruthy();
      expect(screen.getByText('repo-middle')).toBeTruthy();

      // Verify order: newest first, then middle, then oldest
      const allButtons = screen.getAllByRole('button');
      const pausedSessionButtons = allButtons.filter(btn =>
        btn.textContent?.includes('repo-oldest') ||
        btn.textContent?.includes('repo-newest') ||
        btn.textContent?.includes('repo-middle')
      );

      expect(pausedSessionButtons).toHaveLength(3);
      expect(pausedSessionButtons[0].textContent).toContain('repo-newest');
      expect(pausedSessionButtons[1].textContent).toContain('repo-middle');
      expect(pausedSessionButtons[2].textContent).toContain('repo-oldest');
    });

    it('should call onResumeSession when paused session is clicked', async () => {
      const onResumeSession = mock(() => {});
      const pausedSessions = [
        createPausedSession({ id: 'paused-session-1', repositoryName: 'repo-to-resume' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          pausedSessions={pausedSessions}
          onResumeSession={onResumeSession}
        />
      );

      // Expand the paused section
      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      // Click the paused session
      const sessionButton = screen.getByText('repo-to-resume').closest('button')!;
      fireEvent.click(sessionButton);

      expect(onResumeSession).toHaveBeenCalledTimes(1);
      expect(onResumeSession).toHaveBeenCalledWith('paused-session-1');
    });

    it('should navigate to session page only after resume succeeds', async () => {
      const onResumeSession = mock(() => Promise.resolve());
      const pausedSessions = [
        createPausedSession({ id: 'paused-session-nav', repositoryName: 'repo-nav' }),
      ];

      const { router } = await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          pausedSessions={pausedSessions}
          onResumeSession={onResumeSession}
        />
      );

      // Expand the paused section
      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      // Click the paused session
      const sessionButton = screen.getByText('repo-nav').closest('button')!;
      fireEvent.click(sessionButton);

      // Navigation happens after resume succeeds
      await waitFor(() => {
        expect(router.state.location.pathname).toBe('/sessions/paused-session-nav');
      });
    });

    it('should not navigate when onResumeSession returns a rejected promise', async () => {
      const consoleErrorSpy = mock(() => {});
      const originalError = console.error;
      console.error = consoleErrorSpy;

      try {
        const onResumeSession = mock(() => Promise.reject(new Error('Resume failed')));
        const pausedSessions = [
          createPausedSession({ id: 'paused-fail', repositoryName: 'repo-fail' }),
        ];

        const { router } = await renderWithRouter(
          <ActiveSessionsSidebar
            {...defaultProps()}
            pausedSessions={pausedSessions}
            onResumeSession={onResumeSession}
          />
        );

        // Expand the paused section
        const pausedButton = screen.getByText('Paused').closest('button')!;
        fireEvent.click(pausedButton);

        // Click the paused session
        const sessionButton = screen.getByText('repo-fail').closest('button')!;
        fireEvent.click(sessionButton);

        // The error should be caught and logged, not thrown as unhandled rejection
        await waitFor(() => {
          expect(consoleErrorSpy).toHaveBeenCalled();
        });
        const errorCall = consoleErrorSpy.mock.calls.find(
          (call: unknown[]) => typeof call[0] === 'string' && call[0].includes('Failed to resume session')
        );
        expect(errorCall).toBeTruthy();

        // Navigation should NOT happen when resume fails
        expect(router.state.location.pathname).not.toBe('/sessions/paused-fail');
      } finally {
        console.error = originalError;
      }
    });

    it.each([
      {
        kind: 'quick',
        session: createMockQuickSession({ locationPath: 'gone-folder', pausedAt: '2026-01-01T00:00:00Z' }),
        refusal: {
          error: "This session's folder was not found. Put it back, then resume again.",
          code: 'session_folder_missing',
        },
      },
      {
        kind: 'worktree',
        session: createMockWorktreeSession({ title: 'gone-folder', pausedAt: '2026-01-01T00:00:00Z' }),
        refusal: {
          error: "This session's folder could not be read (EACCES). Fix the access, then resume again.",
          code: 'session_folder_unreadable',
        },
      },
    ])('shows the server sentence and stays put when resuming a $kind session is refused', async ({ session, refusal }) => {
      resumeRefusal = refusal;
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { router } = await renderWithRouter(
          <ActiveSessionsSidebar
            {...defaultProps()}
            pausedSessions={[session]}
            onResumeSession={async (id) => {
              await resumeSession(id);
            }}
          />
        );

        fireEvent.click(screen.getByText('Paused').closest('button')!);
        expect(screen.queryByRole('alertdialog')).toBeNull();
        fireEvent.click(screen.getByText('gone-folder').closest('button')!);

        const dialog = await screen.findByRole('alertdialog');
        expect(within(dialog).getByText('Resume Failed')).toBeTruthy();
        expect(within(dialog).getByText(refusal.error)).toBeTruthy();
        expect(router.state.location.pathname).toBe('/');

        fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
        await waitForAbsent(() => screen.queryByRole('alertdialog'));
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('should sort paused sessions deterministically when pausedAt values are equal', async () => {
      const samePausedAt = '2025-02-01T00:00:00Z';
      const pausedSessions = [
        createPausedSession({
          id: 'session-c',
          repositoryName: 'repo-c',
          pausedAt: samePausedAt,
        }),
        createPausedSession({
          id: 'session-a',
          repositoryName: 'repo-a',
          pausedAt: samePausedAt,
        }),
        createPausedSession({
          id: 'session-b',
          repositoryName: 'repo-b',
          pausedAt: samePausedAt,
        }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={pausedSessions} />
      );

      // Click the "Paused" accordion to expand it
      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      // All three paused sessions should be visible
      const allButtons = screen.getAllByRole('button');
      const pausedSessionButtons = allButtons.filter(btn =>
        btn.textContent?.includes('repo-a') ||
        btn.textContent?.includes('repo-b') ||
        btn.textContent?.includes('repo-c')
      );

      expect(pausedSessionButtons).toHaveLength(3);
      // With equal pausedAt, should sort by id ascending (session-a, session-b, session-c)
      expect(pausedSessionButtons[0].textContent).toContain('repo-a');
      expect(pausedSessionButtons[1].textContent).toContain('repo-b');
      expect(pausedSessionButtons[2].textContent).toContain('repo-c');
    });
  });

  describe('Session filter toggle', () => {
    it('should render "All" and "Mine" buttons when sessionFilter is provided', async () => {
      const onChange = mock(() => {});

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      expect(screen.getByText('All')).toBeTruthy();
      expect(screen.getByText('Mine')).toBeTruthy();
    });

    it('should not render filter toggle when sessionFilter is not provided', async () => {
      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
        />
      );

      expect(screen.queryByText('All')).toBeNull();
      expect(screen.queryByText('Mine')).toBeNull();
    });

    it('should not render filter toggle when collapsed', async () => {
      const onChange = mock(() => {});

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          collapsed={true}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      expect(screen.queryByText('All')).toBeNull();
      expect(screen.queryByText('Mine')).toBeNull();
    });

    it('should call onChange with correct value when buttons are clicked', async () => {
      const onChange = mock(() => {});

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      fireEvent.click(screen.getByText('Mine'));
      expect(onChange).toHaveBeenCalledWith('mine');

      fireEvent.click(screen.getByText('All'));
      expect(onChange).toHaveBeenCalledWith('all');
    });

    it('should reflect active mode via aria-pressed', async () => {
      const onChange = mock(() => {});

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'mine', onChange }}
        />
      );

      const allButton = screen.getByText('All');
      const mineButton = screen.getByText('Mine');

      expect(allButton.getAttribute('aria-pressed')).toBe('false');
      expect(mineButton.getAttribute('aria-pressed')).toBe('true');
    });

    it('should NOT render "Shared" filter button when sharedAccountsAvailable is false', async () => {
      const onChange = mock(() => {});
      setSharedAccountsAvailable(false);

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      expect(screen.getByText('All')).toBeTruthy();
      expect(screen.getByText('Mine')).toBeTruthy();
      expect(screen.queryByText('Shared')).toBeNull();
    });

    it('should render "Shared" filter button when sharedAccountsAvailable is true', async () => {
      const onChange = mock(() => {});
      setSharedAccountsAvailable(true);

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      expect(screen.getByText('Shared')).toBeTruthy();
    });

    it('should call onChange with "shared" when Shared button clicked', async () => {
      const onChange = mock(() => {});
      setSharedAccountsAvailable(true);

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'all', onChange }}
        />
      );

      fireEvent.click(screen.getByText('Shared'));
      expect(onChange).toHaveBeenCalledWith('shared');
    });

    it('should reflect shared mode via aria-pressed', async () => {
      const onChange = mock(() => {});
      setSharedAccountsAvailable(true);

      await renderWithRouter(
        <ActiveSessionsSidebar
          {...defaultProps()}
          sessionFilter={{ mode: 'shared', onChange }}
        />
      );

      expect(screen.getByText('Shared').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByText('All').getAttribute('aria-pressed')).toBe('false');
    });
  });

  describe('Shared session badge', () => {
    it('should render "Shared" badge for sessions with isShared true', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ repositoryName: 'shared-repo', isShared: true }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('shared-repo')).toBeTruthy();
      expect(screen.getByText('Shared')).toBeTruthy();
    });

    it('should NOT render "Shared" badge for sessions with isShared false', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ repositoryName: 'normal-repo', isShared: false }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('normal-repo')).toBeTruthy();
      expect(screen.queryByText('Shared')).toBeNull();
    });

    it('should append [Shared] to tooltip in collapsed mode for shared sessions', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'shared-repo',
            title: 'shared-branch',
            isShared: true,
            prepareForConversion: null,
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} sessions={sessions} />
      );

      const buttons = screen.getAllByRole('button');
      const sessionButton = buttons.find(btn =>
        btn.getAttribute('title')?.includes('shared-repo / shared-branch')
      );
      expect(sessionButton?.getAttribute('title')).toContain('[Shared]');
    });
  });

  describe('Worktree owner label (createdByUsername)', () => {
    it('should render creator username in multi-user mode when createdByUsername is set', async () => {
      setAuthMode('multi-user');
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'multi-user-repo',
            createdByUsername: 'alice',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const label = screen.getByTestId('session-creator-username');
      expect(label.textContent).toBe('alice');
    });

    it('renders the badge with the exact corner-pinned classes and the title, and reserves room for it (the extracted CreatorBadge keeps the sidebar markup byte-identical)', async () => {
      setAuthMode('multi-user');
      setCurrentUser({ id: 'self-uuid', username: 'me', homeDir: '/home/me' });
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ createdBy: 'self-uuid', createdByUsername: 'me' } as Partial<WorktreeSession>),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const label = screen.getByTestId('session-creator-username');
      expect(label.className).toBe(
        'absolute top-2 right-2 max-w-[6rem] truncate text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-200',
      );
      expect(label.getAttribute('title')).toBe('me');
      expect(label.parentElement?.querySelector('.pr-20')).not.toBeNull();
    });

    it('should NOT render creator username span when createdByUsername is null (legacy session)', async () => {
      setAuthMode('multi-user');
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'legacy-repo',
            createdByUsername: null,
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      // The session item still renders, but the creator-username span must
      // not be mounted at all (truthy gate prevents <span>{null}</span> from
      // being emitted as an empty placeholder element).
      expect(screen.getByText('legacy-repo')).toBeTruthy();
      expect(screen.queryByTestId('session-creator-username')).toBeNull();
    });

    it('should NOT render creator username in single-user mode even when createdByUsername is set', async () => {
      // authMode defaults to 'none' from resetAuth(); do NOT call setAuthMode here
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'single-user-repo',
            createdByUsername: 'alice',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      // Gating: in single-user (authMode === 'none'), even a populated
      // createdByUsername must not be displayed.
      expect(screen.getByText('single-user-repo')).toBeTruthy();
      expect(screen.queryByTestId('session-creator-username')).toBeNull();
    });

    it('should style creator badge with indigo (self) when session.createdBy matches currentUser.id', async () => {
      setAuthMode('multi-user');
      setCurrentUser({ id: 'self-uuid', username: 'me', homeDir: '/home/me' });
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'my-own-repo',
            createdBy: 'self-uuid',
            createdByUsername: 'me',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const label = screen.getByTestId('session-creator-username');
      const classes = label.className.split(' ');
      // Self: indigo present, amber absent (polarity-flip pair).
      // Uses Tailwind alpha-shorthand `bg-<color>-500/20` so the badge
      // tints the existing slate sidebar rather than punching a solid block.
      expect(classes).toContain('bg-indigo-500/20');
      expect(classes).toContain('text-indigo-200');
      expect(classes).not.toContain('bg-amber-500/20');
      expect(classes).not.toContain('text-amber-200');
    });

    it('should style creator badge with amber (other) when session.createdBy differs from currentUser.id', async () => {
      setAuthMode('multi-user');
      setCurrentUser({ id: 'self-uuid', username: 'me', homeDir: '/home/me' });
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'someone-elses-repo',
            createdBy: 'other-uuid',
            createdByUsername: 'alice',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const label = screen.getByTestId('session-creator-username');
      const classes = label.className.split(' ');
      // Other: amber present, indigo absent (polarity-flip pair)
      expect(classes).toContain('bg-amber-500/20');
      expect(classes).toContain('text-amber-200');
      expect(classes).not.toContain('bg-indigo-500/20');
      expect(classes).not.toContain('text-indigo-200');
    });

    it('should style creator badge as "other" (amber) when currentUser is null (e.g. session loaded before login resolves)', async () => {
      setAuthMode('multi-user');
      // currentUser intentionally not set (null after resetAuth)
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'unknown-viewer-repo',
            createdBy: 'some-uuid',
            createdByUsername: 'alice',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const label = screen.getByTestId('session-creator-username');
      const classes = label.className.split(' ');
      // Without a known viewer identity we conservatively treat the session
      // as "not mine" so it never falsely flags as the viewer's own.
      expect(classes).toContain('bg-amber-500/20');
      expect(classes).not.toContain('bg-indigo-500/20');
    });

    it('should render BOTH [Shared] badge and creator username for shared sessions (no collision)', async () => {
      setAuthMode('multi-user');
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({
            repositoryName: 'shared-repo',
            isShared: true,
            prepareForConversion: null,
            createdByUsername: 'shared-acct',
          }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      // Both UI elements visible — they live in distinct DOM nodes so no
      // textual collision; visual collision is prevented by reserved
      // padding (pr-20 on the inner content column when the label renders).
      expect(screen.getByText('shared-repo')).toBeTruthy();
      const sharedBadge = screen.getByText('Shared');
      const creatorLabel = screen.getByTestId('session-creator-username');
      expect(sharedBadge).toBeTruthy();
      expect(creatorLabel.textContent).toBe('shared-acct');
      // Sanity: they are different DOM nodes (not the same element).
      expect(sharedBadge).not.toBe(creatorLabel);
    });
  });

  describe('End control on paused items', () => {
    function createPausedSession(overrides: Partial<Session> = {}): Session {
      return createMockWorktreeSession({ pausedAt: new Date().toISOString(), ...overrides });
    }

    function createStopTasks(): UseSessionStopTasksReturn {
      return {
        tasks: [],
        addTask: mock(() => true),
        removeTask: mock(() => {}),
        getTask: mock(() => undefined),
        markAsFailed: mock(() => {}),
        markAsSucceeded: mock(() => {}),
        markAsPending: mock(() => {}),
        hookFailure: null,
        reportHookFailure: mock(() => {}),
        dismissHookFailure: mock(() => {}),
      };
    }

    async function renderPausedSidebar(onResumeSession: () => void, stopTasks: UseSessionStopTasksReturn, collapsed = false) {
      await renderWithRouter(
        <SessionStopTasksContext.Provider value={stopTasks}>
          <ActiveSessionsSidebar
            {...defaultProps()}
            collapsed={collapsed}
            pausedSessions={[createPausedSession({ id: 'paused-session-1', repositoryName: 'repo-to-end' })]}
            onResumeSession={onResumeSession}
          />
        </SessionStopTasksContext.Provider>
      );
    }

    it('clicking End opens the dialog without resuming, and confirming ends that session', async () => {
      const onResumeSession = mock(() => {});
      const stopTasks = createStopTasks();
      await renderPausedSidebar(onResumeSession, stopTasks);

      fireEvent.click(screen.getByText('Paused').closest('button')!);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'End session repo-to-end' }));
      });

      expect(onResumeSession).not.toHaveBeenCalled();
      const confirm = await screen.findByRole('button', { name: 'End Session' });
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect(stopTasks.addTask).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'paused-session-1', action: 'stop' })
      );
      expect(onResumeSession).not.toHaveBeenCalled();
    });

    // NOTE: `managedByConfig` is injected by a mock factory here; the
    // WebSocket/valibot parse path is not exercised (see packages/integration/src/).
    it('the End dialog says a managed paused session comes back, and says nothing for a hand-made one', async () => {
      const openDialog = async (overrides: Partial<Session>) => {
        await renderWithRouter(
          <SessionStopTasksContext.Provider value={createStopTasks()}>
            <ActiveSessionsSidebar
              {...defaultProps()}
              pausedSessions={[createPausedSession({ repositoryName: 'repo-to-end', ...overrides })]}
              onResumeSession={mock(() => {})}
            />
          </SessionStopTasksContext.Provider>
        );
        fireEvent.click(screen.getByText('Paused').closest('button')!);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'End session repo-to-end' }));
        });
        await screen.findByRole('button', { name: 'End Session' });
      };

      await openDialog({ managedByConfig: true });
      expect(screen.getByText(MANAGED_SESSION_DELETE_NOTICE)).toBeTruthy();

      cleanup();
      await openDialog({});
      expect(screen.queryByText(MANAGED_SESSION_DELETE_NOTICE)).toBeNull();
    });

    it('clicking End does not bubble to an enclosing click handler', async () => {
      const ancestorClick = mock(() => {});
      await renderWithRouter(
        <div onClick={ancestorClick}>
          <SessionStopTasksContext.Provider value={createStopTasks()}>
            <ActiveSessionsSidebar
              {...defaultProps()}
              pausedSessions={[createPausedSession({ id: 'paused-session-1', repositoryName: 'repo-to-end' })]}
              onResumeSession={mock(() => {})}
            />
          </SessionStopTasksContext.Provider>
        </div>
      );

      fireEvent.click(screen.getByText('Paused').closest('button')!);
      ancestorClick.mockClear();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'End session repo-to-end' }));
      });

      expect(ancestorClick).not.toHaveBeenCalled();
    });

    it('clicking the item itself still resumes it (control for the stopPropagation pin)', async () => {
      const onResumeSession = mock(() => {});
      await renderPausedSidebar(onResumeSession, createStopTasks());

      fireEvent.click(screen.getByText('Paused').closest('button')!);
      fireEvent.click(screen.getByText('repo-to-end').closest('button')!);

      expect(onResumeSession).toHaveBeenCalledWith('paused-session-1');
    });

    it('collapsed sidebar has no End control (the dashboard covers it)', async () => {
      await renderPausedSidebar(mock(() => {}), createStopTasks(), true);

      expect(screen.queryByRole('button', { name: /End session/ })).toBeNull();
    });
  });

  describe('Orphaned sessions', () => {
    it('should render "Unrecoverable" label for orphaned sessions in the active list', async () => {
      const orphaned = createMockWorktreeSession({
        repositoryName: 'broken-repo',
        title: 'broken-branch',
        recoveryState: 'orphaned',
      });
      const sessions = [createSessionWithActivity(orphaned, 'idle')];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      expect(screen.getByText('broken-repo')).toBeTruthy();
      expect(screen.getByText('Unrecoverable')).toBeTruthy();
      // Regular activity secondary line is replaced, so the title should NOT
      // be rendered for orphaned sessions.
      expect(screen.queryByText('broken-branch')).toBeNull();
    });

    it('should include "Unrecoverable" in the tooltip for orphaned active session', async () => {
      const orphaned = createMockWorktreeSession({
        repositoryName: 'broken-repo',
        title: 'broken-branch',
        recoveryState: 'orphaned',
      });
      const sessions = [createSessionWithActivity(orphaned, 'idle')];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
      );

      const sessionButton = screen.getByText('broken-repo').closest('button')!;
      expect(sessionButton.getAttribute('title')).toContain('Unrecoverable');
    });

    it('should render "Unrecoverable" label for orphaned sessions in the paused list', async () => {
      const orphaned = createMockWorktreeSession({
        repositoryName: 'orphan-paused',
        title: 'paused-title',
        pausedAt: new Date().toISOString(),
        recoveryState: 'orphaned',
      });

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} pausedSessions={[orphaned]} />
      );

      // Expand the paused accordion
      const pausedButton = screen.getByText('Paused').closest('button')!;
      fireEvent.click(pausedButton);

      expect(screen.getByText('orphan-paused')).toBeTruthy();
      expect(screen.getByText('Unrecoverable')).toBeTruthy();
    });
  });

  describe('Restart All Agents button', () => {
    const originalFetch = globalThis.fetch;
    let restartAllResponse: unknown;

    beforeEach(() => {
      restartAllResponse = { restarted: 0, failed: 0, skipped: 0, results: [] };
      globalThis.fetch = Object.assign(
        mock(async (input: RequestInfo | URL): Promise<Response> => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('/restart-all-agents')) {
            return new Response(JSON.stringify(restartAllResponse), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }),
        { preconnect: () => {} },
      ) as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('should render restart all agents button when expanded', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);
      const button = screen.getByTitle('Restart all agents');
      expect(button).toBeTruthy();
    });

    it('should not render restart all agents button when collapsed', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} collapsed={true} />);
      expect(screen.queryByTitle('Restart all agents')).toBeNull();
    });

    it('should show confirmation dialog when clicked', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);
      const user = userEvent.setup();
      await user.click(screen.getByTitle('Restart all agents'));

      await waitFor(() => {
        expect(screen.getByText('Restart All Agents')).toBeTruthy();
        expect(screen.getByText(/This will restart every active agent worker/)).toBeTruthy();
        expect(screen.getByText(/terminal agents \(such as Claude Code\)/i)).toBeTruthy();
        expect(screen.getByText(/embedded agents/i)).toBeTruthy();
        expect(screen.getByText(/conversations continue/i)).toBeTruthy();
        expect(screen.getByText(/never received its initial task/i)).toBeTruthy();
        expect(
          screen.getByText(/plain terminal \(shell\) workers are left running/i)
        ).toBeTruthy();
      });
      await waitForAbsent(() => screen.queryByText(/Terminal workers will not be affected/));
    });

    it('should call API and show result message on confirm', async () => {
      restartAllResponse = { restarted: 3, failed: 0, skipped: 0, results: [] };
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const user = userEvent.setup();
      await user.click(screen.getByTitle('Restart all agents'));

      await waitFor(() => {
        expect(screen.getByText('Restart All')).toBeTruthy();
      });

      await user.click(screen.getByText('Restart All'));

      await waitFor(() => {
        expect(screen.getByText('Restarted 3 agents.')).toBeTruthy();
      });
    });

    // Issue #1519: `restarted === 0 && failed === 0` used to always mean "no
    // agent workers exist". After the fix it can also mean "every candidate
    // worker was skipped" (all-terminal sessions, or dormant/idle-evicted
    // embedded agents). These two cases must render distinguishable text.
    it('should distinguish "all skipped" from "no targets at all" when nothing was restarted or failed', async () => {
      restartAllResponse = { restarted: 0, failed: 0, skipped: 2, results: [] };
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const user = userEvent.setup();
      await user.click(screen.getByTitle('Restart all agents'));

      await waitFor(() => {
        expect(screen.getByText('Restart All')).toBeTruthy();
      });

      await user.click(screen.getByText('Restart All'));

      const noTargetsMessage = formatRestartMessage({ restarted: 0, failed: 0, skipped: 0, results: [] });
      const allSkippedMessage = formatRestartMessage({ restarted: 0, failed: 0, skipped: 2, results: [] });

      await waitFor(() => {
        expect(screen.getByText(allSkippedMessage)).toBeTruthy();
        expect(allSkippedMessage).not.toBe(noTargetsMessage);
      });
      await waitForAbsent(() => screen.queryByText(noTargetsMessage));
    });

    it('should show a distinct message when there are no agent workers at all', async () => {
      restartAllResponse = { restarted: 0, failed: 0, skipped: 0, results: [] };
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} />);

      const user = userEvent.setup();
      await user.click(screen.getByTitle('Restart all agents'));

      await waitFor(() => {
        expect(screen.getByText('Restart All')).toBeTruthy();
      });

      await user.click(screen.getByText('Restart All'));

      const noTargetsMessage = formatRestartMessage({ restarted: 0, failed: 0, skipped: 0, results: [] });

      await waitFor(() => {
        expect(screen.getByText(noTargetsMessage)).toBeTruthy();
      });
    });
  });

  describe('formatRestartMessage', () => {
    it('reports "no agent workers found" when restarted, failed, and skipped are all zero', () => {
      expect(formatRestartMessage({ restarted: 0, failed: 0, skipped: 0, results: [] })).toBe(
        'No agent workers found.'
      );
    });

    it('reports a distinct skipped-only message when nothing restarted or failed but some were skipped', () => {
      const message = formatRestartMessage({ restarted: 0, failed: 0, skipped: 2, results: [] });
      expect(message).not.toBe('No agent workers found.');
      expect(message).toContain('skipped');
      expect(message).toContain('2');
    });

    it('reports a simple restarted-count message when nothing failed or was skipped', () => {
      expect(formatRestartMessage({ restarted: 1, failed: 0, skipped: 0, results: [] })).toBe(
        'Restarted 1 agent.'
      );
      expect(formatRestartMessage({ restarted: 3, failed: 0, skipped: 0, results: [] })).toBe(
        'Restarted 3 agents.'
      );
    });

    it('includes failed and skipped counts when both are nonzero alongside restarted', () => {
      const message = formatRestartMessage({ restarted: 1, failed: 2, skipped: 3, results: [] });
      expect(message).toContain('Restarted 1');
      expect(message).toContain('failed 2');
      expect(message).toContain('skipped 3');
    });

    it('summarises from the counts of a shared-schema response whose rows carry outcomes and an error', () => {
      const data: RestartAllAgentsResponse = {
        restarted: 1,
        failed: 1,
        skipped: 0,
        results: [
          { sessionId: 's1', workerId: 'w1', workerType: 'agent', outcome: 'restarted' },
          { sessionId: 's2', workerId: 'w2', workerType: 'embedded-agent', outcome: 'failed', error: 'boom' },
        ],
      };
      expect(formatRestartMessage(data)).toBe('Restarted 1, failed 1.');
    });
  });

  describe('Repository grouping (Issue #1292)', () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it('renders a header per group with session counts when 2+ groups exist', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a2', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      const headerA = document.querySelector('[aria-controls="session-group-repo-a-list"]');
      const headerB = document.querySelector('[aria-controls="session-group-repo-b-list"]');
      expect(headerA).toBeTruthy();
      expect(headerB).toBeTruthy();
      expect(headerA?.textContent).toContain('Repo A');
      expect(headerA?.textContent).toContain('2');
      expect(headerB?.textContent).toContain('Repo B');
      expect(headerB?.textContent).toContain('1');
    });

    it('collapsing a group header hides its sessions but keeps the count badge visible', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A', title: 'branch-a1' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B', title: 'branch-b1' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      expect(screen.getByText('branch-a1')).toBeTruthy();

      const headerA = document.querySelector('[aria-controls="session-group-repo-a-list"]') as HTMLButtonElement;
      fireEvent.click(headerA);

      expect(screen.queryByText('branch-a1')).toBeNull();
      expect(headerA.textContent).toContain('1');
      expect(headerA.getAttribute('aria-expanded')).toBe('false');
      // The sibling group is unaffected by collapsing this one.
      expect(screen.getByText('branch-b1')).toBeTruthy();
    });

    it('persists group collapse state to localStorage on toggle and restores it on the next mount', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      const headerA = document.querySelector('[aria-controls="session-group-repo-a-list"]') as HTMLButtonElement;
      expect(headerA.getAttribute('aria-expanded')).toBe('true'); // default expanded (M3)
      fireEvent.click(headerA);

      expect(localStorage.getItem('agent-console:sidebar-group-collapsed:repo-a')).toBe('true');

      cleanup();

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);
      const restoredHeaderA = document.querySelector('[aria-controls="session-group-repo-a-list"]');
      expect(restoredHeaderA?.getAttribute('aria-expanded')).toBe('false');
    });

    it('renders flat with no group header when exactly one group exists (R6 single-group degradation)', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a2', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      expect(document.querySelectorAll('[aria-controls^="session-group-"]')).toHaveLength(0);
      // Both sessions still render, just without a header.
      expect(screen.getAllByText('Repo A')).toHaveLength(2);
    });

    it('renders a flat icon list with no group headers when the sidebar is collapsed, even with multiple repositories (R5)', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} collapsed={true} sessions={sessions} />
      );

      expect(document.querySelectorAll('[aria-controls^="session-group-"]')).toHaveLength(0);
      // Still one activity indicator per session (flat icon list).
      expect(screen.getAllByLabelText(/^Activity:/)).toHaveLength(2);
    });

    it('R7: does not render an empty header once filtering removes every session for a repository', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);
      expect(document.querySelector('[aria-controls="session-group-repo-b-list"]')).toBeTruthy();
      cleanup();

      // Simulate the mine/shared filter (applied upstream in routes/__root.tsx,
      // BEFORE `sessions` reaches this component) having removed every
      // repo-b session. Filter-then-group composition (R7): the component
      // must never fabricate a lingering empty header for repo-b.
      const filteredSessions = sessions.filter(
        (s) => s.session.type === 'worktree' && s.session.repositoryId === 'repo-a'
      );
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={filteredSessions} />);

      expect(document.querySelector('[aria-controls="session-group-repo-b-list"]')).toBeNull();
      // Down to a single group -> R6 degradation also applies, no header at all.
      expect(document.querySelectorAll('[aria-controls^="session-group-"]')).toHaveLength(0);
    });

    it('M5: shows an activity indicator on a collapsed group header when it contains a non-idle session', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'asking'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      const headerA = document.querySelector('[aria-controls="session-group-repo-a-list"]') as HTMLButtonElement;
      const headerB = document.querySelector('[aria-controls="session-group-repo-b-list"]') as HTMLButtonElement;

      // Collapse both: repo-a has an attention-worthy (asking) session, repo-b is idle-only.
      fireEvent.click(headerA);
      fireEvent.click(headerB);

      expect(headerA.querySelector('[aria-label="Activity: asking"]')).toBeTruthy();
      expect(headerB.querySelector('[aria-label^="Activity:"]')).toBeNull();
    });

    it('does not show the collapsed-group activity indicator while the group is expanded', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'asking'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      const headerA = document.querySelector('[aria-controls="session-group-repo-a-list"]') as HTMLButtonElement;
      // Still expanded (default) — the session's own indicator is visible
      // inline; the header itself must not duplicate it.
      expect(headerA.querySelector('[aria-label="Activity: asking"]')).toBeNull();
    });

    it('renders quick sessions under a dedicated "Quick sessions" group, ordered after repository groups', async () => {
      const sessions = [
        createSessionWithActivity(createMockQuickSession({ id: 'q1' }), 'idle'),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
      ];

      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

      const quickHeader = document.querySelector(`[aria-controls="session-group-${QUICK_SESSIONS_GROUP_KEY}-list"]`);
      expect(quickHeader).toBeTruthy();
      expect(quickHeader?.textContent).toContain('Quick sessions');

      const headers = Array.from(document.querySelectorAll('[aria-controls^="session-group-"]'));
      const headerIds = headers.map((h) => h.getAttribute('aria-controls'));
      expect(headerIds.indexOf('session-group-repo-a-list')).toBeLessThan(
        headerIds.indexOf(`session-group-${QUICK_SESSIONS_GROUP_KEY}-list`)
      );
    });

    it('invariant: the paused section still renders below the grouped session list (grouping does not swallow it)', async () => {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'a1', repositoryId: 'repo-a', repositoryName: 'Repo A' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'b1', repositoryId: 'repo-b', repositoryName: 'Repo B' }),
          'idle'
        ),
      ];
      const pausedSessions = [
        createMockWorktreeSession({ pausedAt: new Date().toISOString(), repositoryName: 'paused-repo' }),
      ];

      await renderWithRouter(
        <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} pausedSessions={pausedSessions} />
      );

      // Exactly the 2 repository groups — the paused section is not folded
      // into the grouped region as a third group.
      expect(document.querySelectorAll('[aria-controls^="session-group-"]')).toHaveLength(2);
      expect(screen.getByText('Paused')).toBeTruthy();
    });

    it('invariant: "No active sessions" still renders when the session list is empty, unaffected by grouping', async () => {
      await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={[]} />);

      expect(screen.getByText('No active sessions')).toBeTruthy();
      expect(document.querySelectorAll('[aria-controls^="session-group-"]')).toHaveLength(0);
    });
  });
});

describe('ActiveSessionsSidebar view modes (flat / tree)', () => {
  const VIEW_KEY = 'session-view-mode';

  const baseProps = () => ({
    collapsed: false,
    onToggle: () => {},
    sessions: [] as SessionWithActivity[],
    width: SIDEBAR_DEFAULT_WIDTH,
    onWidthChange: () => {},
  });

  // Mirrors how routes/__root.tsx wires the persisted hook into the sidebar.
  function SidebarWithViewMode(props: { sessions: SessionWithActivity[]; collapsed?: boolean; pausedSessions?: Session[]; allSessionIds?: ReadonlySet<string> }) {
    const { viewMode, setViewMode } = useSessionViewMode();
    return (
      <ActiveSessionsSidebar
        {...baseProps()}
        {...props}
        sessionViewMode={{ mode: viewMode, onChange: setViewMode }}
      />
    );
  }

  const named = (id: string, repositoryName: string, extra: Partial<Omit<WorktreeSession, 'type'>> = {}) =>
    createMockWorktreeSession({ id, repositoryName, ...extra });

  const family = () => [
    createSessionWithActivity(named('orch', 'orch-repo'), 'idle'),
    createSessionWithActivity(named('kid-1', 'kid-repo', { parentSessionId: 'orch', worktreeId: 'k1' }), 'active'),
    createSessionWithActivity(named('kid-2', 'kid-repo', { parentSessionId: 'orch', worktreeId: 'k2' }), 'asking'),
    createSessionWithActivity(named('lost', 'lost-repo', { parentSessionId: 'gone' }), 'idle'),
  ];

  beforeEach(() => {
    localStorage.clear();
    resetAuth();
    repositoriesResponse = { repositories: [] };
    orchestratorDesignationCalls = [];
    resumeRefusal = null;
    installGlobalFetchMock();
  });

  afterEach(() => {
    cleanup();
    resetAuth();
    localStorage.clear();
    globalThis.fetch = originalGlobalFetch;
  });

  const rowFor = (id: string) => document.querySelector(`[data-session-id="${id}"]`) as HTMLElement | null;

  it('renders Flat and Tree buttons with aria-pressed, defaulting to Flat', async () => {
    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);

    expect(screen.getByRole('button', { name: 'Flat' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Tree' }).getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('[data-depth]')).toBeNull();
  });

  it('does not render the view toggle when sessionViewMode is not provided', async () => {
    await renderWithRouter(<ActiveSessionsSidebar {...baseProps()} sessions={family()} />);

    expect(screen.queryByRole('button', { name: 'Tree' })).toBeNull();
  });

  it('persists the chosen mode to localStorage and restores it on remount', async () => {
    const first = await renderWithRouter(<SidebarWithViewMode sessions={family()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tree' }));

    expect(localStorage.getItem(VIEW_KEY)).toBe('tree');
    expect(screen.getByRole('button', { name: 'Tree' }).getAttribute('aria-pressed')).toBe('true');
    first.unmount?.();
    cleanup();

    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);
    expect(screen.getByRole('button', { name: 'Tree' }).getAttribute('aria-pressed')).toBe('true');
    expect(rowFor('kid-1')?.getAttribute('data-depth')).toBe('1');
  });

  it('renders children indented under their parent in tree view', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);

    expect(rowFor('orch')?.getAttribute('data-depth')).toBe('0');
    expect(rowFor('orch')?.getAttribute('aria-level')).toBe('1');
    expect(rowFor('kid-1')?.getAttribute('data-depth')).toBe('1');
    expect(rowFor('kid-1')?.getAttribute('aria-level')).toBe('2');
    expect(rowFor('kid-1')?.style.paddingLeft).not.toBe('0px');
    expect(rowFor('orch')?.style.paddingLeft).toBe('0px');
    // Children follow the same activity priority as the flat list: asking before active.
    const order = Array.from(document.querySelectorAll('[data-session-id]')).map((e) => e.getAttribute('data-session-id'));
    expect(order).toEqual(['orch', 'kid-2', 'kid-1', 'lost']);
  });

  it('collapses and expands a subtree with the chevron', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);

    const chevron = screen.getByRole('button', { name: 'Collapse children of orch-repo' });
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
    // Only nodes with children get a chevron.
    expect(document.querySelectorAll('button[aria-expanded][aria-label$="children of kid-repo"]')).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: /children of/ })).toHaveLength(1);

    fireEvent.click(chevron);
    expect(rowFor('kid-1')).toBeNull();
    expect(rowFor('kid-2')).toBeNull();
    expect(rowFor('orch')).toBeTruthy();
    const expand = screen.getByRole('button', { name: 'Expand children of orch-repo' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(expand);
    expect(rowFor('kid-1')).toBeTruthy();
    expect(rowFor('kid-2')).toBeTruthy();
  });

  it('shows an orphan at the root with a "parent gone" badge that has a title', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);

    expect(rowFor('lost')?.getAttribute('data-depth')).toBe('0');
    const badges = screen.getAllByText('parent gone');
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute('title')).toBe('The parent session no longer exists.');
  });

  describe.each([
    {
      reason: 'gone',
      text: 'parent gone',
      title: 'The parent session no longer exists.',
      pausedIds: [] as string[],
      knownIds: [] as string[],
    },
    {
      reason: 'paused',
      text: 'parent paused',
      title: 'The parent session is paused.',
      pausedIds: ['dad'],
      knownIds: ['dad'],
    },
    {
      reason: 'hidden',
      text: 'parent hidden',
      title: 'the parent session is not shown in this list (hidden by the filter, or it has no active worker)',
      pausedIds: [] as string[],
      knownIds: ['dad'],
    },
  ])('orphan whose parent is $reason', ({ text, title, pausedIds, knownIds }) => {
    it('shows the matching badge text and title', async () => {
      localStorage.setItem(VIEW_KEY, 'tree');
      const sessions = [createSessionWithActivity(named('kid', 'kid-repo', { parentSessionId: 'dad' }), 'idle')];
      const paused = pausedIds.map((id) => named(id, 'dad-repo', { pausedAt: new Date().toISOString() }));
      await renderWithRouter(
        <SidebarWithViewMode sessions={sessions} pausedSessions={paused} allSessionIds={new Set(['kid', ...knownIds])} />
      );

      const badge = screen.getByText(text);
      expect(badge.getAttribute('title')).toBe(title);
      expect(screen.getAllByText(/^parent (gone|paused|hidden)$/)).toHaveLength(1);
    });
  });

  it('prefers "parent paused" over "parent hidden" when the parent is both paused and in the unfiltered list', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    const sessions = [createSessionWithActivity(named('kid', 'kid-repo', { parentSessionId: 'dad' }), 'idle')];
    const paused = [named('dad', 'dad-repo', { pausedAt: new Date().toISOString() })];
    await renderWithRouter(
      <SidebarWithViewMode sessions={sessions} pausedSessions={paused} allSessionIds={new Set(['kid', 'dad'])} />
    );

    expect(screen.getByText('parent paused')).toBeTruthy();
    expect(screen.queryByText('parent hidden')).toBeNull();
  });

  it('keeps a parent cycle as "parent gone" even when both members are known', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    const sessions = [
      createSessionWithActivity(named('a', 'a-repo', { parentSessionId: 'b' }), 'idle'),
      createSessionWithActivity(named('b', 'b-repo', { parentSessionId: 'a' }), 'idle'),
    ];
    await renderWithRouter(<SidebarWithViewMode sessions={sessions} allSessionIds={new Set(['a', 'b'])} />);

    expect(screen.getAllByText('parent gone')).toHaveLength(2);
  });

  it('keeps the flat ordering and rows unchanged in flat view', async () => {
    await renderWithRouter(<SidebarWithViewMode sessions={family()} />);

    expect(screen.queryByText('parent gone')).toBeNull();
    expect(screen.queryAllByRole('button', { name: /children of/ })).toHaveLength(0);
    const names = screen.getAllByText(/-repo$/).map((e) => e.textContent);
    expect(names).toEqual(['orch-repo', 'kid-repo', 'kid-repo', 'lost-repo']);
  });

  it('renders the same flat icon column with no indent when the sidebar is collapsed in tree view', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    await renderWithRouter(<SidebarWithViewMode sessions={family()} collapsed />);

    expect(document.querySelector('[data-depth]')).toBeNull();
    expect(document.querySelector('[role="list"]')).toBeNull();
    expect(screen.queryByText('parent gone')).toBeNull();
    expect(screen.queryAllByRole('button', { name: /children of/ })).toHaveLength(0);
  });

  it('leaves the paused list unchanged in tree view', async () => {
    localStorage.setItem(VIEW_KEY, 'tree');
    const paused = [createMockWorktreeSession({ id: 'p1', repositoryName: 'paused-repo', parentSessionId: 'orch', pausedAt: new Date().toISOString() })];
    await renderWithRouter(<SidebarWithViewMode sessions={family()} pausedSessions={paused} />);

    expect(screen.getByText('Paused')).toBeTruthy();
    fireEvent.click(screen.getByText('Paused'));
    expect(screen.getByText('paused-repo')).toBeTruthy();
    expect(rowFor('p1')).toBeNull();
  });
});

describe('Orchestrator flag control (Issue #1643 PR-2)', () => {
  let onToggle: ReturnType<typeof mock>;
  let onWidthChange: ReturnType<typeof mock>;

  const defaultProps = () => ({
    collapsed: false,
    onToggle,
    sessions: [] as SessionWithActivity[],
    width: SIDEBAR_DEFAULT_WIDTH,
    onWidthChange,
  });

  beforeEach(() => {
    onToggle = mock(() => {});
    onWidthChange = mock(() => {});
    resetAuth();
    repositoriesResponse = { repositories: [] };
    orchestratorDesignationCalls = [];
    resumeRefusal = null;
    installGlobalFetchMock();
  });

  afterEach(() => {
    cleanup();
    resetAuth();
    globalThis.fetch = originalGlobalFetch;
  });

  function repository(overrides: Partial<Repository> = {}): Repository {
    return {
      id: 'repo-1',
      name: 'repo-1',
      path: '/path/to/repo-1',
      createdAt: new Date().toISOString(),
      orchestratorSessionIds: [],
      ...overrides,
    } as Repository;
  }

  // AC invariant: a nested <button> is invalid HTML and explicitly ruled out.
  // This must hold across the whole rendered sidebar, not only the flag
  // control's own row, since a regression could just as easily reintroduce
  // nesting elsewhere.
  it('never nests a <button> inside another <button> anywhere in the sidebar', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockQuickSession({ id: 'quick-1' }),
        'idle'
      ),
    ];

    const { container } = await renderWithRouter(
      <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
    );

    const flagButton = await waitFor(() => screen.getByTestId('orchestrator-flag-session-a'));

    expect(container.querySelectorAll('button button')).toHaveLength(0);
    // The flag button must remain a DOM sibling of the row <button> (both
    // children of the same wrapping `relative` <div>), not merely absent
    // from inside it -- this still holds after the flag moved from
    // top-right to below the activity indicator (Issue #1660).
    const rowButton = flagButton.parentElement?.querySelector('button:not([data-orchestrator-flag])');
    expect(rowButton).toBeTruthy();
    expect(rowButton?.parentElement).toBe(flagButton.parentElement);
  });

  it('only renders the flag control for worktree sessions, never quick sessions', async () => {
    const sessions = [
      createSessionWithActivity(createMockQuickSession({ id: 'quick-1' }), 'idle'),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    expect(document.querySelectorAll('[data-orchestrator-flag]')).toHaveLength(0);
  });

  it('renders exactly one lit flag for the repository holding the designation, and none lit otherwise', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-b', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    // Polled as strings, not element identity -- see `orchestratorFlagStates`
    // and the sidebar relight measurement in this PR's body. This test's own
    // assertion normally succeeds on the first `waitFor` pass, so the whole
    // file's total time moved only slightly: 2.46/2.15/2.28 s before this
    // change vs 2.16/2.01/2.27 s after (3 runs each, whole-file `bun test`).
    await waitFor(() => {
      expect(orchestratorFlagStates()).toEqual([
        ['orchestrator-flag-session-a', 'true'],
        ['orchestrator-flag-session-b', 'false'],
      ]);
    });
  });

  it('renders zero lit flags when the repository has no designation', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: [] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    await waitFor(() => {
      expect(screen.getByTestId('orchestrator-flag-session-a')).toBeTruthy();
    });
    const lit = document.querySelectorAll('[data-orchestrator-flag-lit="true"]');
    expect(lit).toHaveLength(0);
  });

  // reach: fails if isOrchestratorFlagLit stops checking membership in the
  // full array (e.g. reverts to a single `=== id` comparison) -- a
  // repository can have several designated sessions lit at once.
  it('renders two lit flags at once when the repository designates two sessions', async () => {
    repositoriesResponse = {
      repositories: [repository({ id: 'repo-1', orchestratorSessionIds: ['session-a', 'session-b'] })],
    };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-1', repositoryName: 'repo-1' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-b', repositoryId: 'repo-1', repositoryName: 'repo-1' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-c', repositoryId: 'repo-1', repositoryName: 'repo-1' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    await waitFor(() => {
      expect(screen.getByTestId('orchestrator-flag-session-a').getAttribute('data-orchestrator-flag-lit')).toBe('true');
      expect(screen.getByTestId('orchestrator-flag-session-b').getAttribute('data-orchestrator-flag-lit')).toBe('true');
      expect(screen.getByTestId('orchestrator-flag-session-c').getAttribute('data-orchestrator-flag-lit')).toBe('false');
    });
  });

  it('raises the designation when an unlit flag is clicked, without triggering row navigation', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: [] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    const { router } = await renderWithRouter(
      <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
    );

    const flagButton = await waitFor(() => screen.getByTestId('orchestrator-flag-session-a'));
    fireEvent.click(flagButton);

    await waitFor(() => {
      expect(orchestratorDesignationCalls).toContainEqual({ method: 'POST', sessionId: 'session-a' });
    });
    // Row navigation must not have fired -- the click must not bubble to
    // the row's own onClick.
    expect(router.state.location.pathname).toBe('/');
  });

  it('clears the designation when a lit flag is clicked, without triggering row navigation', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    const { router } = await renderWithRouter(
      <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
    );

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));

    await waitFor(() => {
      expect(orchestratorDesignationCalls).toContainEqual({ method: 'DELETE', sessionId: 'session-a' });
    });
    expect(router.state.location.pathname).toBe('/');
  });

  // reach: fails if handleOrchestratorFlagClick is made unconditional --
  // i.e. it opens the confirmation dialog on every lit-flag click instead of
  // only when isLastDesignation is true. MEASURED (not predicted): with the
  // `else if (isLastDesignation)` branch temporarily collapsed into a bare
  // `else { setClearConfirmOpen(true); }`, this test FAILED (timeout waiting
  // for the DELETE call, since it never fires until the dialog is confirmed);
  // restored, it PASSES. Both runs recorded in the PR report.
  it('clicking a lit flag when it is one of TWO designations removes it directly, with NO confirmation dialog', async () => {
    repositoriesResponse = {
      repositories: [repository({ id: 'repo-1', orchestratorSessionIds: ['session-a', 'session-b'] })],
    };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-1', repositoryName: 'repo-1' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-b', repositoryId: 'repo-1', repositoryName: 'repo-1' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    await waitFor(() => {
      expect(orchestratorDesignationCalls).toContainEqual({ method: 'DELETE', sessionId: 'session-a' });
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  // reach: fails if isLastDesignation is computed incorrectly (e.g. always
  // false, or checks something other than array length === 1) -- the
  // dialog must still gate the DELETE when this session is the sole
  // remaining designation.
  it('clicking a lit flag when it is the LAST designation shows the confirmation dialog with the unchanged copy', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(within(dialog).getByText('Clear Orchestrator designation for repo-a?')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'This repository will have no designated Orchestrator; labeled-Issue webhooks and fallback notifications will not be delivered until one is set.'
      )
    ).toBeTruthy();
    // No DELETE has fired yet -- the dialog only opened, it did not confirm.
    expect(orchestratorDesignationCalls).toEqual([]);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));

    await waitFor(() => {
      expect(orchestratorDesignationCalls).toContainEqual({ method: 'DELETE', sessionId: 'session-a' });
    });
  });

  // Clearing a repository's designation leaves it with no designated
  // Orchestrator at all, breaking labeled-Issue webhook routing and the
  // fallback-notification path until someone re-designates -- so the
  // confirm dialog's copy must state that consequence exactly, not just
  // "are you sure". Full-string match, not a substring/regex presence
  // check, since this sentence is also the visual acceptance criterion verified
  // verbatim in Browser QA.
  it('shows a confirmation dialog with the exact clear-consequence copy when a lit flag is clicked', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(
      within(dialog).getByText(
        'This repository will have no designated Orchestrator; labeled-Issue webhooks and fallback notifications will not be delivered until one is set.'
      )
    ).toBeTruthy();
    expect(within(dialog).getByText('Clear Orchestrator designation for repo-a?')).toBeTruthy();
    // No DELETE has fired yet -- the dialog only opened, it did not confirm.
    expect(orchestratorDesignationCalls).toEqual([]);
  });

  it('issues no request when the clear confirmation dialog is cancelled', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitForAbsent(() => screen.queryByRole('alertdialog'));
    expect(orchestratorDesignationCalls).toEqual([]);
    // The flag remains lit (unchanged) and clickable again.
    expect(flagButton.getAttribute('data-orchestrator-flag-lit')).toBe('true');
    expect(flagButton.hasAttribute('disabled')).toBe(false);
  });

  // Polarity measured: fails when the raise (add) path also opens
  // setClearConfirmOpen(true) (reverted after measuring) -- see
  // handleOrchestratorFlagClick's first branch in ActiveSessionsSidebar.tsx.
  it('adding never shows a dialog', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-b', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const unlitFlagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-b');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('false');
      return el;
    });
    fireEvent.click(unlitFlagButton);

    expect(screen.queryByRole('alertdialog')).toBeNull();

    await waitFor(() => {
      expect(orchestratorDesignationCalls).toContainEqual({ method: 'POST', sessionId: 'session-b' });
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  // CodeRabbit finding on PR #1657: a failed raise/clear request used to only
  // re-enable the button, with no visible feedback (e.g. a 403 for a
  // non-owner's session in multi-user `all` mode, or a network error).
  it('shows a transient, visible error message when raising the designation fails', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: [] })] };
    globalThis.fetch = Object.assign(
      mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
        if (url.includes('/api/repositories') && method === 'GET') {
          return new Response(JSON.stringify(completeWireBody(repositoriesResponse)), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.match(/\/api\/sessions\/([^/]+)\/orchestrator-designation$/) && method === 'POST') {
          return new Response(JSON.stringify({ error: 'Not authorized to designate this session' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
      { preconnect: () => {} }
    ) as typeof fetch;

    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    const { router } = await renderWithRouter(
      <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
    );

    const flagButton = await waitFor(() => screen.getByTestId('orchestrator-flag-session-a'));
    fireEvent.click(flagButton);

    await waitFor(() => {
      expect(screen.getByText('Not authorized to designate this session')).toBeTruthy();
    });
    // The button itself must re-enable (not stuck pending) and row
    // navigation must not have fired.
    expect(flagButton.hasAttribute('disabled')).toBe(false);
    expect(router.state.location.pathname).toBe('/');
  });

  it('shows a transient, visible error message when clearing the designation fails', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    globalThis.fetch = Object.assign(
      mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
        if (url.includes('/api/repositories') && method === 'GET') {
          return new Response(JSON.stringify(completeWireBody(repositoriesResponse)), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.match(/\/api\/sessions\/([^/]+)\/orchestrator-designation$/) && method === 'DELETE') {
          return new Response(null, { status: 500 });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
      { preconnect: () => {} }
    ) as typeof fetch;

    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));

    // No server-provided `error`/`message` field on a bare 500 -- falls back
    // to `handleApiError`'s fallback message + status text.
    await waitFor(() => {
      expect(screen.getByText(/Failed to clear Orchestrator designation/)).toBeTruthy();
    });
    expect(flagButton.hasAttribute('disabled')).toBe(false);
  });

  // Issue #1660: the flag moved from top-right (coupled to
  // `showCreatorUsername`'s right-28/right-2 toggle) to directly below the
  // activity indicator, left-aligned under it.
  it('positions the flag left-aligned under the indicator column, not top-right beside the creator badge', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: [] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => screen.getByTestId('orchestrator-flag-session-a'));
    const classTokens = flagButton.className.split(/\s+/);
    expect(classTokens).toContain('left-3');
    // Token match, not substring: `right-28`/`right-2` must be fully gone,
    // not merely absent as a whole-string match.
    expect(classTokens).not.toContain('right-28');
    expect(classTokens).not.toContain('right-2');
    // Pin the composed vertical-offset token (0.75rem button padding p-3 +
    // 1.25rem row-1 line-height text-sm = 2rem, the text column's own row-2
    // start), full-token match so a drift in either term is caught, not just
    // presence of `top-[calc(`.
    expect(classTokens).toContain('top-[calc(0.75rem_+_1.25rem)]');
  });

  it('reserves a spacer slot below the activity indicator for worktree sessions, but not for quick sessions', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: [] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
      createSessionWithActivity(createMockQuickSession({ id: 'quick-1' }), 'idle'),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    await waitFor(() => {
      expect(screen.getByTestId('orchestrator-flag-session-a')).toBeTruthy();
    });

    // Exactly one spacer: the worktree session's row reserves room for its
    // flag button; the quick session's row (no flag control) does not.
    expect(document.querySelectorAll('[data-orchestrator-flag-spacer]')).toHaveLength(1);
  });

  it('anchors the error tooltip to the left edge, not the right, now that the flag sits near the sidebar\'s left side', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    globalThis.fetch = Object.assign(
      mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
        if (url.includes('/api/repositories') && method === 'GET') {
          return new Response(JSON.stringify(completeWireBody(repositoriesResponse)), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.match(/\/api\/sessions\/([^/]+)\/orchestrator-designation$/) && method === 'DELETE') {
          return new Response(null, { status: 500 });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
      { preconnect: () => {} }
    ) as typeof fetch;

    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    await renderWithRouter(<ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />);

    const flagButton = await waitFor(() => {
      const el = screen.getByTestId('orchestrator-flag-session-a');
      expect(el.getAttribute('data-orchestrator-flag-lit')).toBe('true');
      return el;
    });
    fireEvent.click(flagButton);

    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));

    const tooltip = await waitFor(() => screen.getByText(/Failed to clear Orchestrator designation/));
    const classTokens = tooltip.className.split(/\s+/);
    expect(classTokens).toContain('left-0');
    expect(classTokens).not.toContain('right-0');
  });

  // Collapsed sidebar takes SessionItem's separate early-return branch,
  // which never renders the flag control or its spacer (per #1657's
  // existing ruling, restated in #1660's PR body) -- pin that omission
  // explicitly rather than relying on it never having been tested.
  it('omits the flag control and its spacer entirely in collapsed mode, while still rendering the row icon', async () => {
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    const sessions = [
      createSessionWithActivity(
        createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
        'idle'
      ),
    ];

    const { queryClient } = await renderWithRouter(
      <ActiveSessionsSidebar {...defaultProps()} collapsed={true} sessions={sessions} />
    );

    // Wait for the ACTUAL repositories query to settle in this component's
    // own QueryClient -- not the `repositoriesResponse` fixture variable,
    // which is already true synchronously before any fetch or render
    // happens and so proves nothing about timing. This is the same async
    // work (queryFn -> QueryClient cache -> re-render) a regression
    // reintroducing the flag under `collapsed` would race against.
    await waitFor(() => {
      expect(queryClient.getQueryState(repositoryKeys.all())?.status).toBe('success');
    });

    expect(document.querySelectorAll('[data-orchestrator-flag]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-orchestrator-flag-spacer]')).toHaveLength(0);

    // Positive control: the collapsed row itself still rendered, via its
    // own simpler button (title includes the activity label), same pattern
    // as the "should show tooltip with activity state label when collapsed"
    // test above.
    const buttons = screen.getAllByRole('button');
    const collapsedRowButton = buttons.find((btn) => btn.getAttribute('title')?.includes('Idle'));
    expect(collapsedRowButton).toBeTruthy();
  });

  // Issue #1700: the sidebar's repositories query used to only ever be kept
  // fresh by handlers wired on the Dashboard route. On any other route, a
  // server restart's `repositories-sync` reconnect frame was never consumed,
  // so an errored repositories query stayed errored forever. This test
  // mounts the app-wide fix (`useRepositoryRegistrySync`) alongside the
  // sidebar and drives the errored-query-repair path end to end.
  it('after the repositories query is in error state, a repositories-sync payload restores the lit flag without any refetch', async () => {
    const restoreWebSocket = installMockWebSocket();
    resetWebSocket();
    globalThis.fetch = Object.assign(
      mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
        if (url.includes('/api/repositories') && method === 'GET') {
          // Polarity guard: GET /api/repositories always fails in this test.
          // If the fix were invalidate-only, this rejecting fetch is the
          // only way an active observer could ever re-fetch, and the flag
          // must NOT relight through that path -- only via the WS payload's
          // direct `setQueryData` write.
          return new Response(null, { status: 500 });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
      { preconnect: () => {} }
    ) as typeof fetch;

    try {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
          'idle'
        ),
      ];

      const { queryClient } = await renderWithRouter(
        <>
          <RepositoryRegistrySyncMounter />
          <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
        </>
      );

      await waitFor(() => {
        expect(queryClient.getQueryState(repositoryKeys.all())?.status).toBe('error');
      });

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'repositories-sync',
            // clonedSourceRepoPath is required (nullable) by the WS wire
            // schema (v.strictObject in app-server-message.ts), unlike the
            // REST-mock `repository()` helper above whose payload never
            // passes through schema validation.
            repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'], clonedSourceRepoPath: null })],
          }),
        );
      });

      // Polled as strings, not element identity -- see `orchestratorFlagStates`.
      await waitFor(() => {
        expect(orchestratorFlagStates()).toEqual([['orchestrator-flag-session-a', 'true']]);
      });
    } finally {
      restoreWebSocket();
    }
  });

  // Issue #1700 correction: TanStack Query retains the last successful
  // `data` across an error for an already-populated query (it does not
  // reset to `undefined`), so the reachable-in-production shape is not
  // "error state repairs itself" (the test above) but "a query that already
  // has correct cached data receives a corrected value via the WS payload,
  // while never entering an error state at all". This test drives that
  // shape directly: cache starts populated and correct, a
  // `repositories-sync` payload arrives with a *different* designation, and
  // the previously-lit flag must go dark while the newly-designated
  // session's flag lights up.
  //
  // Timing (Issue 1731). This test used to hit the 5000 ms cap under host
  // load. Measured with `performance.now()` at four points, 3 runs alone /
  // 3 runs inside the full file, quiet host (load 1.0-1.5), before the fix:
  //   render:      48-54 ms alone, 2.7-4.1 ms in-file
  //   start wait:  62-65 ms alone, 4.5-5.7 ms in-file
  //   simulate:    ~1 ms
  //   relight:     2559-3130 ms alone, 2879-3633 ms in-file  (93-99 %)
  // The relight wait was not React or polling: its first `waitFor` pass ran
  // before the re-render, failed at `expect(lit[0]).toBe(<element>)`, and
  // that one failing element comparison cost 3236 ms synchronously (see
  // `orchestratorFlagStates`). With the assertion below, relight settles in
  // single-digit ms; after `act(simulateMessage)` the cache already holds the
  // corrected designation and one async `act` tick commits the re-render.
  // Polarity, measured with the 1704 `setQueryData` replaced by the pre-fix
  // `invalidateQueries`: the DOM never relights and the bounded `waitFor`
  // fails via the relight assertion at 1548-1636 ms (3 runs), i.e. its own
  // 1500 ms timeout, not the 5000 ms cap.
  it('when the cache holds a stale designation, a repositories-sync payload with a corrected designation relights exactly the newly-designated session\'s flag', async () => {
    const restoreWebSocket = installMockWebSocket();
    resetWebSocket();
    repositoriesResponse = { repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-a'] })] };
    installGlobalFetchMock();

    try {
      const sessions = [
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'session-a', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
          'idle'
        ),
        createSessionWithActivity(
          createMockWorktreeSession({ id: 'session-b', repositoryId: 'repo-a', repositoryName: 'repo-a' }),
          'idle'
        ),
      ];

      const { queryClient } = await renderWithRouter(
        <>
          <RepositoryRegistrySyncMounter />
          <ActiveSessionsSidebar {...defaultProps()} sessions={sessions} />
        </>
      );

      // Starting state. Settle on the query itself (the same signal the
      // collapsed-mode test above uses) rather than on the rendered flags,
      // then read the flags once: after `success` the cache holds the
      // fixture's designation and the sidebar's re-render is what the
      // bounded wait below observes.
      await waitFor(() => {
        expect(queryClient.getQueryState(repositoryKeys.all())?.status).toBe('success');
      });
      await waitFor(
        () => {
          expect(orchestratorFlagStates()).toEqual([
            ['orchestrator-flag-session-a', 'true'],
            ['orchestrator-flag-session-b', 'false'],
          ]);
        },
        { timeout: 1500 }
      );

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'repositories-sync',
            // clonedSourceRepoPath is required (nullable) by the WS wire
            // schema (v.strictObject in app-server-message.ts), unlike the
            // REST-mock `repository()` helper above whose payload never
            // passes through schema validation.
            repositories: [repository({ id: 'repo-a', orchestratorSessionIds: ['session-b'], clonedSourceRepoPath: null })],
          }),
        );
      });
      // One re-render tick: the handler's `setQueryData` already ran inside
      // the `act` above; this lets TanStack Query's observer notification and
      // React's commit land before the single bounded wait below.
      await act(async () => {});

      // Ending state: the designated set changed to session-b -- session-b's
      // flag is now the sole lit flag, and session-a's flag (still present)
      // is dark. Polled as strings, not element identity -- see
      // `orchestratorFlagStates`.
      await waitFor(
        () => {
          expect(orchestratorFlagStates()).toEqual([
            ['orchestrator-flag-session-a', 'false'],
            ['orchestrator-flag-session-b', 'true'],
          ]);
        },
        { timeout: 1500 }
      );
    } finally {
      restoreWebSocket();
    }
  });
});
