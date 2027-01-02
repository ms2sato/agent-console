// NOTE: This test injects schema-derived fields directly via the mock
// factory and DOES NOT exercise the WebSocket/valibot parse path.
// Schema-level wire validation lives in packages/integration/src/.
// Adding a new derived field requires updating BOTH places.
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { useState } from 'react';
import { screen, fireEvent, waitFor, act, cleanup, render } from '@testing-library/react';
import { createRootRoute, createRouter, createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SessionSettings } from '../SessionSettings';
import { WorktreeDeletionTasksContext, SessionStopTasksContext } from '../../contexts/root-contexts';
import { SessionDataContext } from '../../contexts/root-contexts';
import type { UseWorktreeDeletionTasksReturn } from '../../hooks/useWorktreeDeletionTasks';
import type { UseSessionStopTasksReturn } from '../../hooks/useSessionStopTasks';
import type { Session } from '@agent-console/shared';
import { completeWireBody } from '../../test/wire-fixtures';
import { setCurrentUser, _reset as resetAuth } from '../../lib/auth';
import { PARAMETER_AGENTS, createTerminalAgentWorker } from '../sessions/__tests__/terminal-agent-fixtures';

// Helper to create mock Response
function createMockResponse(body: unknown, options: { status?: number; ok?: boolean } = {}) {
  const { status = 200, ok = true } = options;
  return {
    ok,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: mock(() => Promise.resolve(completeWireBody(body))),
  } as unknown as Response;
}

// Default PR link response (no PR exists)
const prLinkResponse = createMockResponse({
  prUrl: null,
  branchName: 'test-branch',
  orgRepo: 'org/repo',
});

// Create mock deletion tasks context
function createMockDeletionTasks(): UseWorktreeDeletionTasksReturn {
  return {
    tasks: [],
    addTask: mock(() => {}),
    removeTask: mock(() => {}),
    getTask: mock(() => undefined),
    markAsFailed: mock(() => {}),
    handleWorktreeDeletionCompleted: mock(() => {}),
    handleWorktreeDeletionFailed: mock(() => {}),
  };
}

// Create mock session stop tasks context. SessionSettings always mounts
// PauseSessionDialog (visibility is controlled by its `open` prop, not by
// conditional rendering), so it always calls useSessionStopTasksContext()
// and requires a Provider ancestor.
function createMockSessionStopTasks(): UseSessionStopTasksReturn {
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

// Helper to render with router and context
async function renderWithRouterAndContext(
  ui: React.ReactNode,
  deletionTasks: UseWorktreeDeletionTasksReturn,
  initialPath = '/',
  sessionStopTasks: UseSessionStopTasksReturn = createMockSessionStopTasks()
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
      },
      mutations: {
        retry: false,
      },
    },
  });

  // Provide the deletion tasks context via the REAL WorktreeDeletionTasksContext
  // (re-exported by routes/__root) instead of a `mock.module`-replaced module --
  // mock.module is process-global in bun:test and would poison every other test
  // file that real-imports routes/__root in the same process (testing.md
  // Anti-Pattern #2). SessionSettings renders DeleteWorktreeDialog, which calls
  // useWorktreeDeletionTasksContext() and requires a Provider ancestor.
  const rootRoute = createRootRoute({
    component: () => (
      <SessionDataContext.Provider value={{ sessions: [], wsInitialized: true, workerActivityStates: {} }}>
        <WorktreeDeletionTasksContext.Provider value={deletionTasks}>
          <SessionStopTasksContext.Provider value={sessionStopTasks}>
            {ui}
          </SessionStopTasksContext.Provider>
        </WorktreeDeletionTasksContext.Provider>
      </SessionDataContext.Provider>
    ),
  });
  const memoryHistory = createMemoryHistory({
    initialEntries: [initialPath],
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: memoryHistory,
    defaultPendingMinMs: 0,
  });

  // Wait for router to be ready
  await act(async () => {
    await router.load();
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  return { ...result, router, queryClient };
}

describe('SessionSettings', () => {
  let originalFetch: typeof fetch;
  let mockFetch: ReturnType<typeof mock<(url: string, init?: RequestInit) => Promise<Response>>>;
  let deleteWorktreeResponses: Response[];
  let mockDeletionTasks: UseWorktreeDeletionTasksReturn;

  const defaultProps = {
    sessionId: 'test-session-id',
    repositoryId: 'test-repo-id',
    currentBranch: 'test-branch',
    worktreePath: '/path/to/worktree',
    isMainWorktree: false,
    onBranchChange: mock(() => {}),
    onSessionRestart: mock(() => {}),
  };

  beforeEach(() => {
    // Save and replace fetch before each test
    originalFetch = globalThis.fetch;
    deleteWorktreeResponses = [];
    mockDeletionTasks = createMockDeletionTasks();

    // Create a mock that handles different endpoints
    mockFetch = mock((url: string, init?: RequestInit) => {
      // Always return PR link response for pr-link endpoint
      if (url.includes('/pr-link')) {
        return Promise.resolve(prLinkResponse);
      }
      // For delete worktree, return from the queue
      if (url.includes('/worktrees/') && init?.method === 'DELETE') {
        const response = deleteWorktreeResponses.shift();
        if (response) {
          return Promise.resolve(response);
        }
        // Default: return accepted response for async deletion
        return Promise.resolve(createMockResponse({ accepted: true }));
      }
      // Default response
      return Promise.resolve(new Response());
    });

    globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} }) as typeof fetch;
    defaultProps.onBranchChange.mockClear();
    defaultProps.onSessionRestart.mockClear();
  });

  afterEach(() => {
    // Restore fetch and cleanup DOM after each test
    globalThis.fetch = originalFetch;
    cleanup();
  });

  /**
   * Helper to open the delete worktree dialog and click the delete button
   */
  const openDeleteWorktreeDialogAndConfirm = async () => {
    // Open menu
    await act(async () => {
      fireEvent.click(screen.getByTitle('Session settings'));
    });

    // Click "Delete Worktree" in menu (there's only one in the menu at this point)
    const menuItems = screen.getAllByText('Delete Worktree');
    // The menu item is in the dropdown, not the dialog
    await act(async () => {
      fireEvent.click(menuItems[0]);
    });

    // Wait for dialog - check for dialog-specific text
    await waitFor(() => {
      expect(screen.getByText('Are you sure you want to delete this worktree?')).toBeTruthy();
    });

    // Find the delete button in the dialog (has btn-danger class)
    const deleteButton = screen
      .getAllByRole('button')
      .find((btn) => btn.textContent === 'Delete Worktree' && btn.className.includes('btn-danger'));
    expect(deleteButton).toBeTruthy();
    await act(async () => {
      fireEvent.click(deleteButton!);
    });
  };

  describe('handleDeleteWorktree', () => {
    it('should call deleteWorktreeAsync and navigate immediately', async () => {
      // Setup: successful delete response -- the server now generates and
      // owns the job id (Issue #1327 S2/S3), so the response carries jobId.
      deleteWorktreeResponses.push(createMockResponse({ accepted: true, jobId: 'server-job-1' }));

      const { router } = await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} />,
        mockDeletionTasks
      );

      await openDeleteWorktreeDialogAndConfirm();

      // Verify fetch was called with correct URL and method (now includes
      // async=true instead of a client-generated taskId).
      await waitFor(() => {
        const calls = mockFetch.mock.calls;
        const deleteCall = calls.find((call) =>
          call[0]?.includes('/worktrees/') && call[1]?.method === 'DELETE'
        );
        expect(deleteCall).toBeTruthy();
        expect(deleteCall![0]).toContain('async=true');
        expect(deleteCall![0]).not.toContain('taskId=');
      });

      // Should navigate to home immediately (async deletion)
      await waitFor(() => {
        expect(router.state.location.pathname).toBe('/');
      });
    });

    it('should add a deletion task keyed off the server-generated jobId once the API call resolves', async () => {
      deleteWorktreeResponses.push(createMockResponse({ accepted: true, jobId: 'server-job-2' }));

      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} />,
        mockDeletionTasks
      );

      await openDeleteWorktreeDialogAndConfirm();

      await waitFor(() => {
        expect(mockDeletionTasks.addTask).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'server-job-2', repositoryId: 'test-repo-id', worktreePath: '/path/to/worktree' })
        );
      });
    });
  });

  describe('pauseDisabled threading (Issue #1247)', () => {
    it('disables the Pause menu entry when pauseDisabled is true', async () => {
      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} pauseDisabled />,
        mockDeletionTasks
      );

      await act(async () => {
        fireEvent.click(screen.getByTitle('Session settings'));
      });

      const pauseButton = screen.getByRole('button', { name: /Pause/ });
      expect((pauseButton as HTMLButtonElement).disabled).toBe(true);
    });

    it('leaves the Pause menu entry enabled when pauseDisabled is false/omitted', async () => {
      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} />,
        mockDeletionTasks
      );

      await act(async () => {
        fireEvent.click(screen.getByTitle('Session settings'));
      });

      const pauseButton = screen.getByRole('button', { name: /Pause/ });
      expect((pauseButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  describe('End Session action', () => {
    it('opens the End Session dialog for this session and confirming registers a stop task for its id', async () => {
      const sessionStopTasks = createMockSessionStopTasks();
      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} currentTitle="my-feature" />,
        mockDeletionTasks,
        '/',
        sessionStopTasks
      );

      await act(async () => {
        fireEvent.click(screen.getByTitle('Session settings'));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /End Session/ }));
      });

      await waitFor(() => {
        expect(screen.getByText('my-feature')).toBeTruthy();
      });
      const confirm = screen
        .getAllByRole('button')
        .find((btn) => btn.textContent === 'End Session' && btn.className.includes('btn-danger'));
      expect(confirm).toBeTruthy();
      await act(async () => {
        fireEvent.click(confirm!);
      });

      expect(sessionStopTasks.addTask).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        action: 'stop',
        sessionTitle: 'my-feature',
      });
    });

    it('is offered for the primary worktree too (isMainWorktree) while Delete Worktree stays hidden', async () => {
      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} isMainWorktree />,
        mockDeletionTasks
      );

      await act(async () => {
        fireEvent.click(screen.getByTitle('Session settings'));
      });

      expect(screen.getByRole('button', { name: /End Session/ })).toBeTruthy();
      expect(screen.queryByText('Delete Worktree')).toBeNull();
    });
  });

  describe('currentSelection derivation threading to RestartSessionDialog (#1592)', () => {
    function createEmbeddedPrimarySession(): Session {
      return {
        type: 'quick',
        id: 'test-session-id',
        locationPath: '/tmp/test-session-id',
        status: 'active',
        activationState: 'running',
        createdAt: '2026-01-01T00:00:00Z',
        workers: [
          {
            id: 'w1',
            type: 'embedded-agent',
            name: 'Embedded Agent',
            createdAt: '2026-01-01T00:00:00Z',
            embeddedAgentId: 'embedded-1',
            activated: true,
            autoCompaction: true, reasoningEffort: null, hasParameterOverride: false,
          },
        ],
        isShared: false,
        prepareForConversion: null,
        recoveryState: 'healthy',
      };
    }

    function createAgentPrimarySession(): Session {
      return {
        type: 'quick',
        id: 'test-session-id',
        locationPath: '/tmp/test-session-id',
        status: 'active',
        activationState: 'running',
        createdAt: '2026-01-01T00:00:00Z',
        workers: [
          {
            id: 'w1',
            type: 'agent',
            name: 'Claude Code',
            createdAt: '2026-01-01T00:00:00Z',
            agentId: 'claude-code',
            activated: true,
          },
        ],
        isShared: false,
        prepareForConversion: null,
        recoveryState: 'healthy',
      };
    }

    async function openRestartDialog() {
      await act(async () => {
        fireEvent.click(screen.getByTitle('Session settings'));
      });
      await act(async () => {
        fireEvent.click(screen.getByText('Restart Session'));
      });
    }

    it('derives currentSelection={kind:"embedded",...} from an embedded-primary session -- the dialog shows the same-definition case, NOT a disabled notice (#1592 removed R6(c))', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/pr-link')) return Promise.resolve(prLinkResponse);
        if (url.includes('/embedded-agents')) {
          return Promise.resolve(createMockResponse({ embeddedAgents: [{ id: 'embedded-1', name: 'Local GPT' }] }));
        }
        if (url.includes('/agents')) {
          return Promise.resolve(createMockResponse({ agents: [] }));
        }
        return Promise.resolve(new Response());
      });

      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} session={createEmbeddedPrimarySession()} />,
        mockDeletionTasks
      );

      await openRestartDialog();

      await waitFor(() => {
        expect(screen.getByText('The conversation is kept.')).toBeTruthy();
      });

      // The dialog is uniform now: no more disabled-with-notice state.
      expect(
        screen.queryByText(/Restarting an embedded-agent session's primary worker isn't supported yet/)
      ).toBeNull();
      const restartButton = screen.getByText('Restart') as HTMLButtonElement;
      expect(restartButton.disabled).toBe(false);
    });

    it('derives currentSelection={kind:"terminal",...} from an agent-primary session', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/pr-link')) return Promise.resolve(prLinkResponse);
        if (url.includes('/embedded-agents')) {
          return Promise.resolve(createMockResponse({ embeddedAgents: [] }));
        }
        if (url.includes('/agents')) {
          return Promise.resolve(createMockResponse({ agents: [{ id: 'claude-code', name: 'Claude Code', isBuiltIn: true }] }));
        }
        return Promise.resolve(new Response());
      });

      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} session={createAgentPrimarySession()} />,
        mockDeletionTasks
      );

      await openRestartDialog();

      await waitFor(() => {
        expect(screen.getByText('Claude Code (built-in)')).toBeTruthy();
      });

      const newSessionButton = screen.getByText('New Session') as HTMLButtonElement;
      expect(newSessionButton.disabled).toBe(false);
      expect(screen.getByText('Continue (-c)')).toBeTruthy();
    });

    it('leaves currentSelection undefined (no notice, not disabled) when the session has no data yet (session undefined)', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/pr-link')) return Promise.resolve(prLinkResponse);
        if (url.includes('/embedded-agents')) {
          return Promise.resolve(createMockResponse({ embeddedAgents: [] }));
        }
        if (url.includes('/agents')) {
          return Promise.resolve(createMockResponse({ agents: [{ id: 'claude-code', name: 'Claude Code', isBuiltIn: true }] }));
        }
        return Promise.resolve(new Response());
      });

      // defaultProps carries no `session` prop -> RestartSessionDialog's
      // `currentSelection` is undefined (don't disable while unknown).
      await renderWithRouterAndContext(
        <SessionSettings {...defaultProps} />,
        mockDeletionTasks
      );

      await openRestartDialog();

      await waitFor(() => {
        expect(screen.getByText('Claude Code (built-in)')).toBeTruthy();
      });

      expect(
        screen.queryByText(/Restarting an embedded-agent session's primary worker isn't supported yet/)
      ).toBeNull();
      const newSessionButton = screen.getByText('New Session') as HTMLButtonElement;
      expect(newSessionButton.disabled).toBe(false);
    });
  });
});

/**
 * "Convert to shared session..." is offered only when the session is personal,
 * a worktree session, owned by the viewer, and its repository has a bound
 * shared account. Each condition is flipped on its own against an otherwise
 * eligible session (positive control: the all-true case shows the item).
 */
describe('SessionSettings - Convert to shared session visibility', () => {
  let originalFetch: typeof fetch;
  let repositories: Array<Record<string, unknown>>;
  let repositoryRequests: number;

  const OWNER = { id: 'user-1', username: 'me', homeDir: '/home/me' };

  function worktreeSession(overrides: Record<string, unknown> = {}): Session {
    return {
      type: 'worktree',
      id: 'test-session-id',
      locationPath: '/path/to/worktree',
      status: 'active',
      activationState: 'running',
      createdAt: '2026-01-01T00:00:00Z',
      workers: [],
      isShared: false,
      prepareForConversion: null,
      recoveryState: 'healthy',
      createdBy: 'user-1',
      repositoryId: 'test-repo-id',
      repositoryName: 'repo',
      worktreeId: 'test-branch',
      isMainWorktree: false,
      ...overrides,
    } as Session;
  }

  const baseProps = {
    sessionId: 'test-session-id',
    repositoryId: 'test-repo-id',
    currentBranch: 'test-branch',
    worktreePath: '/path/to/worktree',
    isMainWorktree: false,
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    repositories = [{ id: 'test-repo-id', sharedAccountUsername: 'team-shared' }];
    repositoryRequests = 0;
    globalThis.fetch = Object.assign(
      mock((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('/pr-link')) return Promise.resolve(createMockResponse({ prUrl: null, branchName: 'test-branch', orgRepo: 'org/repo' }));
        if (url.includes('/api/repositories')) {
          repositoryRequests += 1;
          return Promise.resolve(createMockResponse({ repositories }));
        }
        return Promise.resolve(new Response());
      }),
      { preconnect: () => {} },
    ) as typeof fetch;
    setCurrentUser(OWNER);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetAuth();
    cleanup();
  });

  async function openMenu() {
    await act(async () => {
      fireEvent.click(screen.getByTitle('Session settings'));
    });
  }

  async function renderSettings(session: Session | undefined) {
    await renderWithRouterAndContext(
      <SessionSettings {...baseProps} session={session} />,
      createMockDeletionTasks(),
    );
    // Let the repositories query settle before the menu is opened.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await openMenu();
  }

  it('shows the item when every condition holds', async () => {
    await renderSettings(worktreeSession());
    expect(screen.getByText('Convert to shared session...')).toBeTruthy();
  });

  it('hides the item when the session is already shared', async () => {
    await renderSettings(worktreeSession({ isShared: true }));
    expect(screen.queryByText('Convert to shared session...')).toBeNull();
  });

  it('hides the item for a session that is not a worktree session', async () => {
    const quick: Session = {
      type: 'quick',
      id: 'test-session-id',
      locationPath: '/path/to/worktree',
      status: 'active',
      activationState: 'running',
      createdAt: '2026-01-01T00:00:00Z',
      workers: [],
      isShared: false,
      prepareForConversion: null,
      recoveryState: 'healthy',
      createdBy: 'user-1',
    };
    await renderSettings(quick);
    expect(screen.queryByText('Convert to shared session...')).toBeNull();
  });

  it('hides the item when the viewer is not the session owner', async () => {
    await renderSettings(worktreeSession({ createdBy: 'someone-else' }));
    expect(screen.queryByText('Convert to shared session...')).toBeNull();
  });

  it('hides the item when nobody is logged in', async () => {
    setCurrentUser(null);
    await renderSettings(worktreeSession());
    expect(screen.queryByText('Convert to shared session...')).toBeNull();
  });

  it('hides the item when the repository has no bound shared account', async () => {
    repositories = [{ id: 'test-repo-id', sharedAccountUsername: null }];
    await renderSettings(worktreeSession());
    expect(screen.queryByText('Convert to shared session...')).toBeNull();
    // Positive control: the repositories were actually read, so the hide above is the shared-account condition.
    expect(repositoryRequests).toBeGreaterThan(0);
  });

  it('asks the page to open the dialog with the target account when the item is chosen', async () => {
    const onRequestConvertToShared = mock(() => {});
    await renderWithRouterAndContext(
      <SessionSettings {...baseProps} currentTitle="My session" session={worktreeSession()} onRequestConvertToShared={onRequestConvertToShared} />,
      createMockDeletionTasks(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await openMenu();
    await act(async () => {
      fireEvent.click(screen.getByText('Convert to shared session...'));
    });
    expect(onRequestConvertToShared).toHaveBeenCalledWith({
      sharedAccountUsername: 'team-shared',
      sessionTitle: 'My session',
      hasAgentWorker: false,
    });
  });

  it('tells the page that the session has an agent worker to prepare', async () => {
    const onRequestConvertToShared = mock(() => {});
    const session = worktreeSession({
      workers: [
        { id: 'w1', name: 'Claude', type: 'agent', agentId: 'claude-code-builtin', activated: true, createdAt: '2026-01-01T00:00:00Z' },
      ],
    });
    await renderWithRouterAndContext(
      <SessionSettings {...baseProps} session={session} onRequestConvertToShared={onRequestConvertToShared} />,
      createMockDeletionTasks(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await openMenu();
    await act(async () => {
      fireEvent.click(screen.getByText('Convert to shared session...'));
    });
    expect(onRequestConvertToShared).toHaveBeenCalledWith(expect.objectContaining({ hasAgentWorker: true }));
  });
});

describe('SessionSettings "Model..." item', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    const fetchStub = mock((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const respond = (body: unknown, status = 200) =>
        Promise.resolve(new Response(JSON.stringify(completeWireBody(body)), { status }));
      if (init?.method === 'PATCH') {
        return respond({ error: 'its continueTemplate has no model placeholder' }, 400);
      }
      if (url.includes('/pr-link')) return Promise.resolve(prLinkResponse);
      if (url.includes('/embedded-agents')) return respond({ embeddedAgents: [] });
      if (url.includes('/agents')) return respond({ agents: PARAMETER_AGENTS });
      return respond({}, 404);
    });
    globalThis.fetch = Object.assign(fetchStub, { preconnect: () => {} }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  /** Renders, waits for both agent registries, then opens the settings menu. */
  async function openMenuFor(workers: Session['workers']) {
    let setWorkers: (next: Session['workers']) => void = () => {};
    function Harness() {
      const [current, setCurrent] = useState(workers);
      setWorkers = setCurrent;
      const session = { id: 'session-1', type: 'worktree', workers: current, status: 'active' } as Session;
      return (
        <SessionSettings
          sessionId="session-1"
          repositoryId="repo-1"
          currentBranch="b"
          worktreePath="/p"
          isMainWorktree={false}
          session={session}
        />
      );
    }
    const { queryClient } = await renderWithRouterAndContext(<Harness />, createMockDeletionTasks());
    await waitFor(() =>
      expect(queryClient.getQueryCache().getAll().filter((q) => q.state.status === 'success').length).toBeGreaterThanOrEqual(2),
    );
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Session settings'));
    });
    return { update: (next: Session['workers']) => act(() => setWorkers(next)) };
  }

  const modelItem = () => screen.queryByRole('button', { name: 'Model...' });
  const embedded = { id: 'embedded', type: 'embedded-agent', embeddedAgentId: 'e1' } as Session['workers'][number];

  it('is offered for a terminal agent Restart target and opens the dialog for it', async () => {
    await openMenuFor([createTerminalAgentWorker({ model: 'opus' })]);

    await act(async () => {
      fireEvent.click(modelItem()!);
    });

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Model: opus');
  });

  it.each([
    ['replaced by another terminal agent worker', [createTerminalAgentWorker({ id: 'other' })]],
    ['removed', []],
  ])('closes the dialog for good when its worker is %s', async (_case, next) => {
    const original = createTerminalAgentWorker();
    const { update } = await openMenuFor([original]);
    await act(async () => {
      fireEvent.click(modelItem()!);
    });
    await screen.findByRole('dialog');

    update(next);
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));

    update([original]);
    expect(screen.queryByRole('dialog') === null).toBe(true);
  });

  it('is not offered when the Restart target is an embedded agent beside a terminal agent', async () => {
    await openMenuFor([embedded, createTerminalAgentWorker()]);

    expect(screen.getByRole('button', { name: /Restart Session/ })).toBeTruthy();
    expect(modelItem()).toBeNull();
  });

  it('is not offered for an agent whose templates take no parameter', async () => {
    await openMenuFor([createTerminalAgentWorker({ agentId: 'no-params' })]);

    expect(screen.getByRole('button', { name: /Restart Session/ })).toBeTruthy();
    expect(modelItem()).toBeNull();
  });

  it('is offered when only continueTemplate lacks the placeholder, and the save shows the refusal', async () => {
    await openMenuFor([createTerminalAgentWorker({ agentId: 'resume-drops-model' })]);
    await act(async () => {
      fireEvent.click(modelItem()!);
    });

    const input = await screen.findByRole('textbox', { name: 'Model' });
    fireEvent.change(input, { target: { value: 'sonnet' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });

    expect((await screen.findByRole('alert')).textContent).toBe(
      'its continueTemplate has no model placeholder',
    );
  });
});
