import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from 'bun:test';
// Must be imported before any other import whose graph reaches
// `node:fs`/`node:fs/promises` -- `.claude/rules/testing.md`'s
// static-import-order note. Added for Issue #2356:
// `hookCallerContextFromOriginSession` now calls
// `resolveEmbeddedAgentSandboxConfig`, which reads real settings files;
// memfs isolation keeps the cleanup-hook tests independent of the host's
// own `~/.claude` / `/etc/claude-code` state.
import * as os from 'node:os';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import type { HookCommandResult, Worktree, Session } from '@agent-console/shared';
import type { SessionManager } from '../session-manager.js';
import type { DeleteWorktreeDeps } from '../worktree-deletion-service.js';
import { buildWorktreeSession } from '../../__tests__/utils/build-test-data.js';
import { SessionPausingError } from '../../lib/errors.js';
import { serverConfig } from '../../lib/server-config.js';
import {
  hookCallerContextFromOriginSession,
  assertBashPermissionAllowed,
  type CallerCommandContext,
} from '../caller-command-execution.js';

const TEST_CONFIG_DIR = '/test/config';
const previousConfigHome = process.env.AGENT_CONSOLE_HOME;

// Set before each test because cleanupMemfs() deletes the variable.
beforeEach(() => {
  process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
});

afterAll(() => {
  if (previousConfigHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
  else process.env.AGENT_CONSOLE_HOME = previousConfigHome;
});

// Matches getRepositoriesDir() for TEST_CONFIG_DIR, without mocking config.js.
const REPOS_DIR = `${TEST_CONFIG_DIR}/repositories`;
const REPO_PATH = `${REPOS_DIR}/my-repo`;
const WORKTREE_PATH = `${REPOS_DIR}/my-repo/worktrees/wt-1`;
const OTHER_WORKTREE_PATH = `${REPOS_DIR}/my-repo/worktrees/wt-other`;

// --- Mock worktreeService (now passed as parameter via DeleteWorktreeDeps) ---

const mockListWorktrees = mock<
  (repoPath: string, repoId: string) => Promise<{ worktrees: Worktree[]; pathStatus: 'ok' | 'missing' | 'inaccessible' }>
>(() => Promise.resolve({ worktrees: [], pathStatus: 'ok' }));
const mockRemoveWorktree = mock<
  (
    repoPath: string,
    path: string,
    force: boolean,
    requestUsername?: string | null,
  ) => Promise<{ success: boolean; error?: string }>
>(() => Promise.resolve({ success: true }));
const mockExecuteHookCommand = mock<
  (
    cmd: string,
    cwd: string,
    vars: Record<string, unknown>,
    context: CallerCommandContext,
    requestUsername?: string | null,
  ) => Promise<HookCommandResult>
>(() => Promise.resolve({ success: true }));
const mockIsWorktreeOf = mock<
  (repoPath: string, worktreePath: string, repoId: string) => Promise<boolean>
>(() => Promise.resolve(true));
const mockRemoveOrphanedWorktree = mock<
  (worktreePath: string, requestUsername?: string | null) => Promise<void>
>(() => Promise.resolve());

const mockWorktreeService = {
  listWorktrees: mockListWorktrees,
  removeWorktree: mockRemoveWorktree,
  executeHookCommand: mockExecuteHookCommand,
  isWorktreeOf: mockIsWorktreeOf,
  removeOrphanedWorktree: mockRemoveOrphanedWorktree,
};

// No logger mock needed: `lib/logger.js`'s pino instance is already disabled
// (`enabled: !isTest`) whenever `NODE_ENV === 'test'`, which Bun sets by
// default for `bun test` runs. The real (silent) logger is used directly,
// avoiding a process-global `mock.module()` of a module other test files
// import for real (`.claude/rules/testing.md` Anti-Pattern #2).


// Import after mocks are set up
const {
  deleteWorktree,
  findSessionsAtPath,
  _getDeletionsInProgress,
} = await import('../worktree-deletion-service.js');

// --- Helper to create mock SessionManager ---

type MockSessionManagerMethods = {
  killSessionWorkers: ReturnType<typeof mock<(id: string) => Promise<void>>>;
  forceDeleteSessionAsDeletionLockHolder: ReturnType<typeof mock<(id: string) => Promise<boolean>>>;
  acquireSessionDeletionLock: ReturnType<typeof mock<(id: string) => boolean>>;
  releaseSessionDeletionLock: ReturnType<typeof mock<(id: string) => void>>;
  getSession: ReturnType<typeof mock<(id: string) => Session | undefined>>;
  getAllSessions: ReturnType<typeof mock<() => Session[]>>;
  getAllPausedSessions: ReturnType<typeof mock<() => Promise<Session[]>>>;
};

/**
 * `SessionManager` has private fields, so a stub object literal cannot
 * satisfy it structurally. `Partial<SessionManager>` retains the same
 * private brand, so this single-step cast type-checks without bridging
 * through `unknown`. The fixed, concrete `MockSessionManagerMethods`
 * intersection keeps typo/excess-property checking on the object literal
 * (unlike a generic `<T extends Partial<SessionManager>>` parameter, which
 * would silently defeat it).
 */
function asMockSessionManager(
  stub: Partial<SessionManager> & MockSessionManagerMethods,
): SessionManager & MockSessionManagerMethods {
  return stub as SessionManager & MockSessionManagerMethods;
}

function createMockSessionManager(
  sessions: Session[] = [],
  pausedSessions: Session[] = [],
): SessionManager & MockSessionManagerMethods {
  return asMockSessionManager({
    killSessionWorkers: mock((_id: string) => Promise.resolve()),
    forceDeleteSessionAsDeletionLockHolder: mock((_id: string) => Promise.resolve(true)),
    acquireSessionDeletionLock: mock((_id: string) => true),
    releaseSessionDeletionLock: mock((_id: string) => {}),
    getSession: mock((id: string) => sessions.find((s) => s.id === id)),
    getAllSessions: mock(() => sessions),
    getAllPausedSessions: mock(() => Promise.resolve(pausedSessions)),
  });
}

// --- Helper to create mock dependencies ---

function createMockDeps(overrides: {
  sessions?: Session[];
  pausedSessions?: Session[];
  repo?: { name: string; path: string; cleanupCommand?: string | null };
  findOpenPullRequest?: DeleteWorktreeDeps['findOpenPullRequest'];
  getCurrentBranch?: DeleteWorktreeDeps['getCurrentBranch'];
} = {}): DeleteWorktreeDeps & {
  sessionManager: ReturnType<typeof createMockSessionManager>;
} {
  const sessionManager = createMockSessionManager(overrides.sessions ?? [], overrides.pausedSessions ?? []);
  return {
    worktreeService: mockWorktreeService,
    sessionManager,
    repositoryManager: {
      getRepository: () => overrides.repo ?? { name: 'my-repo', path: REPO_PATH },
    },
    findOpenPullRequest: overrides.findOpenPullRequest ?? (async () => null),
    getCurrentBranch: overrides.getCurrentBranch ?? (async () => 'feature-1'),
  };
}

const DEFAULT_WORKTREE_SESSION = buildWorktreeSession({
  id: 'sess-1',
  repositoryName: 'my-repo',
  worktreeId: 'feature-1',
  locationPath: WORKTREE_PATH,
});

describe('deleteWorktree', () => {
  beforeEach(() => {
    // Issue #2356: `hookCallerContextFromOriginSession` resolves a real
    // settings.json hierarchy via `resolveEmbeddedAgentSandboxConfig`.
    // memfs isolation keeps that resolution independent of the host's own
    // `~/.claude` / `/etc/claude-code` state.
    setupMemfs();
    _getDeletionsInProgress().clear();

    mockListWorktrees.mockReset();
    mockRemoveWorktree.mockReset();
    mockExecuteHookCommand.mockReset();
    mockIsWorktreeOf.mockReset();
    mockRemoveOrphanedWorktree.mockReset();

    mockRemoveWorktree.mockImplementation(() => Promise.resolve({ success: true }));
    mockExecuteHookCommand.mockImplementation(() => Promise.resolve({ success: true, output: 'ok' }));
    mockIsWorktreeOf.mockImplementation(() => Promise.resolve(true));
    mockRemoveOrphanedWorktree.mockImplementation(() => Promise.resolve());
    mockListWorktrees.mockImplementation(() =>
      Promise.resolve({
        worktrees: [
          {
            path: WORKTREE_PATH,
            branch: 'feature-1',
            isMain: false,
            repositoryId: 'repo-1',
            index: 1,
          },
        ],
        pathStatus: 'ok',
      }),
    );
  });

  afterEach(() => {
    cleanupMemfs();
  });

  // --- Repository lookup ---

  it('orphan path: succeeds with git-less cleanup when repository row is unregistered (no sessions)', async () => {
    // Refs #815. When the repository row is missing from the in-memory
    // registry, the worktree has lost its anchor. Instead of returning
    // "not-found" (which leaves the orphan stuck in 'deleting'), the
    // deletion service must perform a git-less fs.rm + DB-row delete.
    const deps = createMockDeps({ sessions: [] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionIds).toEqual([]);
    expect(mockRemoveOrphanedWorktree).toHaveBeenCalledWith(WORKTREE_PATH, null);
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockExecuteHookCommand).not.toHaveBeenCalled();
    expect(deps.sessionManager.killSessionWorkers).not.toHaveBeenCalled();
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).not.toHaveBeenCalled();
    // The orphan path has no repo, so no open-PR precheck ever runs --
    // report that skip explicitly rather than omitting the field
    // (CodeRabbit, Issue #1295).
    expect(result.openPrCheck).toBe('skipped-orphan-cleanup');
  });

  it('orphan path: kills PTYs and deletes sessions when matching sessions exist', async () => {
    const session2 = buildWorktreeSession({
      id: 'sess-2',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: WORKTREE_PATH,
    });
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionIds).toEqual(['sess-1', 'sess-2']);
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-1');
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-2');
    expect(mockRemoveOrphanedWorktree).toHaveBeenCalledWith(WORKTREE_PATH, null);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-2');
    expect(mockRemoveWorktree).not.toHaveBeenCalled(); // git path not used
  });

  it('orphan path: idempotent — fs.rm and deleteByPath both no-op on missing artifacts', async () => {
    // mockRemoveOrphanedWorktree default resolution simulates the no-op
    // shape of removeOrphanedWorktree: rm with force does not throw on
    // missing paths, deleteByPath does not throw on missing rows.
    const deps = createMockDeps({ sessions: [] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(mockRemoveOrphanedWorktree).toHaveBeenCalledTimes(1);
  });

  it('orphan path: rejects worktreePath outside getRepositoriesDir() (security boundary preserved)', async () => {
    const deps = createMockDeps({ sessions: [] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: '/outside/path', force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('validation');
    expect(result.error).toContain('outside managed directory');
    expect(mockRemoveOrphanedWorktree).not.toHaveBeenCalled();
  });

  it('orphan path: rejects when a matching session is the main worktree (invariant preserved)', async () => {
    const mainSession = buildWorktreeSession({
      id: 'sess-main',
      repositoryName: 'my-repo',
      worktreeId: 'main',
      locationPath: WORKTREE_PATH,
      isMainWorktree: true,
    });
    const deps = createMockDeps({ sessions: [mainSession] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('validation');
    expect(result.error).toContain('Cannot remove the main worktree');
    expect(mockRemoveOrphanedWorktree).not.toHaveBeenCalled();
  });

  it('orphan path: returns conflict when deletion is already in progress for the same path', async () => {
    _getDeletionsInProgress().add(WORKTREE_PATH);
    const deps = createMockDeps({ sessions: [] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('conflict');
    expect(mockRemoveOrphanedWorktree).not.toHaveBeenCalled();
  });

  it('orphan path: collects killErrors but still proceeds with cleanup', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;
    deps.sessionManager.killSessionWorkers.mockImplementation(() =>
      Promise.reject(new Error('kill failed')),
    );

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.killErrors).toEqual([{ sessionId: 'sess-1', error: 'kill failed' }]);
    expect(mockRemoveOrphanedWorktree).toHaveBeenCalledTimes(1);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
  });

  it('orphan path: collects sessionDeleteError when deleteSession throws but still reports success', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;
    deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mockImplementation(() =>
      Promise.reject(new Error('DB error')),
    );

    const result = await deleteWorktree(
      { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionDeleteError).toBe('sess-1: DB error');
  });

  // --- Path validation ---

  it('returns validation error when worktree path fails validation', async () => {
    mockIsWorktreeOf.mockImplementation(() => Promise.resolve(false));

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('validation');
    expect(result.error).toContain('Invalid worktree path');
  });

  it('returns validation error when worktree path is outside managed directory', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: '/outside/path', force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('validation');
    expect(result.error).toContain('outside managed directory');
  });

  // --- Main worktree protection ---

  it('returns validation error when session is main worktree', async () => {
    const mainSession = buildWorktreeSession({
      id: 'sess-1',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: WORKTREE_PATH,
      isMainWorktree: true,
    });

    const deps = createMockDeps({ sessions: [mainSession] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('validation');
    expect(result.error).toContain('Cannot remove the main worktree');
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
  });

  // --- Open PR check ---

  it('returns open-pr error when branch has an open PR', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => ({ number: 42, title: 'Some PR' }),
      getCurrentBranch: async () => 'feature-1',
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('open-pr');
    expect(result.error).toContain('open PR #42');
    expect(result.error).not.toMatch(/did not run/);
  });

  it('skips PR check when force=true', async () => {
    const mockFindPr = mock(async () => ({ number: 42, title: 'Some PR' }));
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: mockFindPr,
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(mockFindPr).not.toHaveBeenCalled();
  });

  it('forwards requestUsername to findOpenPullRequest (Issue #885)', async () => {
    const mockFindPr = mock<DeleteWorktreeDeps['findOpenPullRequest']>(
      async () => null,
    );
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: mockFindPr,
      getCurrentBranch: async () => 'feature-1',
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: 'alice' },
      deps,
    );

    expect(result.success).toBe(true);
    // 3rd positional arg is requestUsername — the value the route handler
    // resolved from authUser.username for the gh CLI elevation in
    // github-pr-service (Issue #885).
    expect(mockFindPr).toHaveBeenCalledTimes(1);
    expect(mockFindPr.mock.calls[0]).toEqual(['feature-1', REPO_PATH, 'alice']);
  });

  it('forwards requestUsername to getCurrentBranch (Issue #1623)', async () => {
    const mockGetCurrentBranch = mock<DeleteWorktreeDeps['getCurrentBranch']>(
      async () => 'feature-1',
    );
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      getCurrentBranch: mockGetCurrentBranch,
    });

    // Polarity measured: reverting worktree-deletion-service.ts's open-PR
    // check to call `getCurrentBranch(worktreePath)` (no 2nd arg) makes the
    // assertion below fail (`toEqual` receives only 1 arg).
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: 'alice' },
      deps,
    );

    expect(result.success).toBe(true);
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentBranch.mock.calls[0]).toEqual([WORKTREE_PATH, 'alice']);
  });

  it('forwards a null requestUsername to getCurrentBranch', async () => {
    const mockGetCurrentBranch = mock<DeleteWorktreeDeps['getCurrentBranch']>(
      async () => 'feature-1',
    );
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      getCurrentBranch: mockGetCurrentBranch,
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentBranch.mock.calls[0]).toEqual([WORKTREE_PATH, null]);
  });

  it('returns precheck-failed (not open-pr) when the check throws (Issue #1295)', async () => {
    // Polarity (Issue #1295): a thrown check means "the check could not
    // run", which is a different failure mode than "the check ran and
    // found an open PR" -- `force` must not be the only way past an
    // infrastructure failure.
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => { throw new Error('gh not found'); },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toMatch(/did not run/);
    expect(result.error).toContain('as the server user');
    expect(result.error).not.toContain('has open PR #');
  });

  it('names the identity in the precheck-failed message when requestUsername is set (Issue #1868, #1295)', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => { throw new Error('gh not found'); },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: 'shared1' },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toContain("as shared1 -- the check did not run");
  });

  it('names "the server user" in the precheck-failed message when requestUsername is null (Issue #1868, #1295)', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => { throw new Error('gh not found'); },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toContain("as the server user -- the check did not run");
  });

  it('ends with the web-UI remedy, not a gh-auth instruction, when requestUsername is null (Architect ruling, Issue #1295)', async () => {
    // No caller-identity fallback exists for the precheck (checkCallerOwnsSession
    // rejects any mismatched caller before reaching this code), so a null
    // requestUsername has no identity to "fix gh auth for" -- the message
    // must point at the actual remedy (the web UI, via REST's requester
    // fallback) instead.
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => { throw new Error('gh not found'); },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toContain(
      'this session has no resolvable owner; delete the worktree from the web UI, where the check runs as you, or pass force',
    );
    expect(result.error).not.toContain('fix gh auth for the server user');
  });

  it('ends with a gh-auth instruction naming the identity when requestUsername is set (Issue #1295)', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: async () => { throw new Error('gh not found'); },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: 'shared1' },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toContain('fix gh auth for shared1, or pass force to skip the check');
    expect(result.error).not.toContain('no resolvable owner');
  });

  it('getCurrentBranch failing is also precheck-failed (same catch, Issue #1295)', async () => {
    const mockFindPr = mock(async () => null);
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      getCurrentBranch: async () => { throw new Error('git rev-parse failed'); },
      findOpenPullRequest: mockFindPr,
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toMatch(/did not run/);
    expect(mockFindPr).not.toHaveBeenCalled();
  });

  it('getCurrentBranch resolving to "(unknown)" is precheck-failed, not skipped-detached-head (CodeRabbit, Issue #1295)', async () => {
    // getCurrentBranch converts a git failure to the '(unknown)' sentinel
    // instead of throwing. Before this fix, that fell into the same branch
    // as a real detached HEAD and proceeded to delete WITHOUT completing
    // the open-PR precheck -- fail closed instead.
    const mockFindPr = mock(async () => null);
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      getCurrentBranch: async () => '(unknown)',
      findOpenPullRequest: mockFindPr,
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('precheck-failed');
    expect(result.error).toMatch(/did not run/);
    expect(mockFindPr).not.toHaveBeenCalled();
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
  });

  // --- openPrCheck: reported, never silent (Issue #1295) ---

  describe('openPrCheck result field (Issue #1295)', () => {
    it('(e) force skips the check: openPrCheck is skipped-force and findOpenPullRequest is not called', async () => {
      const mockFindPr = mock(async () => null);
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        findOpenPullRequest: mockFindPr,
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.openPrCheck).toBe('skipped-force');
      expect(mockFindPr).not.toHaveBeenCalled();
    });

    it('(f) detached head skips the check: openPrCheck is skipped-detached-head', async () => {
      const mockFindPr = mock(async () => null);
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        getCurrentBranch: async () => '(detached)',
        findOpenPullRequest: mockFindPr,
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.openPrCheck).toBe('skipped-detached-head');
      expect(mockFindPr).not.toHaveBeenCalled();
    });

    it('(g) the check ran and found nothing: openPrCheck is passed', async () => {
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        findOpenPullRequest: async () => null,
        getCurrentBranch: async () => 'feature-1',
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.openPrCheck).toBe('passed');
    });
  });

  it('skips PR check when branch is detached', async () => {
    const mockFindPr = mock(async () => null);
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      findOpenPullRequest: mockFindPr,
      getCurrentBranch: async () => '(detached)',
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(mockFindPr).not.toHaveBeenCalled();
  });

  // --- Concurrency guard ---

  it('returns conflict error when deletion is already in progress', async () => {
    _getDeletionsInProgress().add(WORKTREE_PATH);

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('conflict');
    expect(result.error).toBe('Deletion already in progress');
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
  });

  it('clears concurrency guard after successful deletion', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(_getDeletionsInProgress().has(WORKTREE_PATH)).toBe(false);
  });

  it('clears concurrency guard after worktree removal failure', async () => {
    mockRemoveWorktree.mockImplementation(() =>
      Promise.resolve({ success: false, error: 'dirty worktree' }),
    );

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(_getDeletionsInProgress().has(WORKTREE_PATH)).toBe(false);
  });

  // --- Happy paths ---

  it('happy path: runs cleanup, kills workers, removes worktree, deletes session', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION],
      repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.cleanupCommandResult).toEqual({ success: true, output: 'ok' });
    expect(result.sessionIds).toEqual(['sess-1']);
    expect(mockExecuteHookCommand).toHaveBeenCalledTimes(1);
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-1');
    expect(mockRemoveWorktree).toHaveBeenCalledTimes(1);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
  });

  it('happy path without sessions: skips kill and delete', async () => {
    const deps = createMockDeps({
      sessions: [],
      repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionIds).toEqual([]);
    expect(deps.sessionManager.killSessionWorkers).not.toHaveBeenCalled();
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).not.toHaveBeenCalled();
  });

  it('happy path without cleanup command: skips cleanup execution', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.cleanupCommandResult).toBeUndefined();
    expect(mockExecuteHookCommand).not.toHaveBeenCalled();
  });

  // --- Failure paths ---

  it('returns failure and does not delete session when worktree removal fails', async () => {
    mockRemoveWorktree.mockImplementation(() =>
      Promise.resolve({ success: false, error: 'dirty worktree' }),
    );

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('dirty worktree');
    expect(result.sessionIds).toEqual(['sess-1']);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).not.toHaveBeenCalled();
  });

  it('returns default error message when removeWorktree error is empty', async () => {
    mockRemoveWorktree.mockImplementation(() =>
      Promise.resolve({ success: false, error: '' }),
    );

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('Failed to remove worktree');
  });

  it('returns success with sessionDeleteError when deleteSession throws', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mockImplementation(() => Promise.reject(new Error('DB error')));

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionDeleteError).toBe('sess-1: DB error');
  });

  // --- Multiple sessions ---

  it('kills workers and deletes all sessions matching the worktree path', async () => {
    const session2 = buildWorktreeSession({
      id: 'sess-2',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: WORKTREE_PATH,
    });

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionIds).toEqual(['sess-1', 'sess-2']);
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-1');
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-2');
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-2');
  });

  it('captures errors from multiple session deletions', async () => {
    const session2 = buildWorktreeSession({
      id: 'sess-2',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: WORKTREE_PATH,
    });

    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });
    deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mockImplementation((id: string) => {
      if (id === 'sess-2') return Promise.reject(new Error('DB error'));
      return Promise.resolve(true);
    });

    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionDeleteError).toBe('sess-2: DB error');
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-2');
  });

  // --- Kill phase error handling (git path) ---

  describe('kill phase error handling (git path)', () => {
    it('proceeds with worktree deletion when killSessionWorkers fails for some sessions (partial failure)', async () => {
      const session2 = buildWorktreeSession({
        id: 'sess-2',
        repositoryName: 'my-repo',
        worktreeId: 'feature-1',
        locationPath: WORKTREE_PATH,
      });

      const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });
      deps.sessionManager.killSessionWorkers.mockImplementation((id: string) => {
        if (id === 'sess-1') return Promise.reject(new Error('PTY process not found'));
        return Promise.resolve();
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.killErrors).toEqual([
        { sessionId: 'sess-1', error: 'PTY process not found' },
      ]);
      expect(mockRemoveWorktree).toHaveBeenCalledTimes(1);
    });

    it('proceeds with worktree deletion when killSessionWorkers fails for all sessions', async () => {
      const session2 = buildWorktreeSession({
        id: 'sess-2',
        repositoryName: 'my-repo',
        worktreeId: 'feature-1',
        locationPath: WORKTREE_PATH,
      });

      const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });
      deps.sessionManager.killSessionWorkers.mockImplementation(() =>
        Promise.reject(new Error('kill failed')),
      );

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.killErrors).toEqual([
        { sessionId: 'sess-1', error: 'kill failed' },
        { sessionId: 'sess-2', error: 'kill failed' },
      ]);
      expect(mockRemoveWorktree).toHaveBeenCalledTimes(1);
    });

    it('omits killErrors from result when all kills succeed', async () => {
      const session2 = buildWorktreeSession({
        id: 'sess-2',
        repositoryName: 'my-repo',
        worktreeId: 'feature-1',
        locationPath: WORKTREE_PATH,
      });

      const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, session2] });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.killErrors).toBeUndefined();
    });
  });

  // --- Issue #882: requestUsername threading (multi-user elevation) ---

  describe('requestUsername threading (Issue #882)', () => {
    it('happy path threads requestUsername into worktreeService.removeWorktree', async () => {
      const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });

      const result = await deleteWorktree(
        {
          repoId: 'repo-1',
          worktreePath: WORKTREE_PATH,
          force: false,
          requestUsername: 'alice',
        },
        deps,
      );

      expect(result.success).toBe(true);
      expect(mockRemoveWorktree).toHaveBeenCalledWith(REPO_PATH, WORKTREE_PATH, false, 'alice');
    });

    it('orphan path threads requestUsername into worktreeService.removeOrphanedWorktree', async () => {
      const deps = createMockDeps({ sessions: [] });
      (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

      const result = await deleteWorktree(
        {
          repoId: 'unregistered-repo',
          worktreePath: WORKTREE_PATH,
          force: false,
          requestUsername: 'alice',
        },
        deps,
      );

      expect(result.success).toBe(true);
      expect(mockRemoveOrphanedWorktree).toHaveBeenCalledWith(WORKTREE_PATH, 'alice');
    });

    it('orphan path: surfaces elevated rm failure as { success: false } with actionable error', async () => {
      // Simulate the elevated `rm -rf` failing (e.g. EACCES on a deeply nested
      // file). `removeOrphanedWorktree` throws; the deletion service must
      // convert the throw into an actionable failure result rather than
      // letting it propagate to the caller as an unhandled rejection.
      mockRemoveOrphanedWorktree.mockImplementation(() =>
        Promise.reject(
          new Error(
            "Failed to remove orphaned worktree as alice: rm: cannot remove '/var/lib/.../wt-1/locked': Permission denied",
          ),
        ),
      );
      const deps = createMockDeps({ sessions: [] });
      (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

      const result = await deleteWorktree(
        {
          repoId: 'unregistered-repo',
          worktreePath: WORKTREE_PATH,
          force: false,
          requestUsername: 'alice',
        },
        deps,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Permission denied');
      expect(result.sessionIds).toEqual([]);
    });

    it('happy path with requestUsername=null preserves the single-user call shape', async () => {
      const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });

      await deleteWorktree(
        {
          repoId: 'repo-1',
          worktreePath: WORKTREE_PATH,
          force: true,
          requestUsername: null,
        },
        deps,
      );

      // null username explicitly threaded through — runAsUser will bypass.
      expect(mockRemoveWorktree).toHaveBeenCalledWith(REPO_PATH, WORKTREE_PATH, true, null);
    });

    /**
     * CodeRabbit follow-up (Issue #2356): the sibling test below asserts a
     * literal `status: 'resolved'` context for `requestUsername: 'alice'`
     * under the ASSUMPTION that AUTH_MODE is not multi-user -- but nothing
     * in the test pinned that. If the test PROCESS inherits
     * `AUTH_MODE=multi-user` from its environment, `resolveEffectiveSpawnUsername`
     * would actually try to elevate for `'alice'` (a user that does not
     * exist on this host), and `resolveEmbeddedAgentSandboxConfig` would
     * reject -- flipping the literal assertion to `{status: 'unresolved'}`
     * non-deterministically, depending on inherited host env rather than on
     * anything this test controls. Same gap, same fix shape as
     * `conditional-wakeup-manager.test.ts`'s `withSingleUser` helper.
     */
    function withSingleUser<T>(fn: () => Promise<T>): Promise<T> {
      const originalAuthMode = process.env.AUTH_MODE;
      delete process.env.AUTH_MODE;
      return fn().finally(() => {
        if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = originalAuthMode;
      });
    }

    it('threads requestUsername to executeHookCommand for the cleanup hook (Issue #883)', async () => {
      await withSingleUser(async () => {
        // Without this threading, the cleanup hook would run as the server
        // user (`agentconsole`) inside a worktree owned by the requesting
        // user, and would lack access to that user's gh / ssh credentials.
        const deps = createMockDeps({
          sessions: [DEFAULT_WORKTREE_SESSION],
          // Display name differs from basename(REPO_PATH): `{{REPO}}` must be the directory name.
          repo: { name: 'Renamed Display Label', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
        });

        const result = await deleteWorktree(
          {
            repoId: 'repo-1',
            worktreePath: WORKTREE_PATH,
            force: false,
            requestUsername: 'alice',
          },
          deps,
        );

        // This test's AUTH_MODE is pinned to NOT multi-user above, so
        // `'alice'` never elevates here -- `resolveEffectiveSpawnUsername`
        // resolves to the SERVER's own OS user regardless of `requestUsername`,
        // exercising the non-elevated resolution path (elevated identity
        // resolution is covered separately in `caller-command-execution.test.ts`'s
        // `withMultiUser` block). The expected context below is a literal, NOT
        // computed by calling `hookCallerContextFromOriginSession` itself -- a
        // self-computed "expected" would pass even if the resolution were wrong,
        // since both sides would compute it identically. The literal is what
        // `resolveEmbeddedAgentSandboxConfig` resolves to against the completely
        // empty memfs state `beforeEach` seeds (no managed/project/user settings
        // files exist, so every layer is absent and every list is empty except
        // `denyWrite`, which names each candidate settings path whether or not it
        // exists).
        expect(result.success).toBe(true);
        expect(mockExecuteHookCommand).toHaveBeenCalledWith(
          'echo cleanup',
          WORKTREE_PATH,
          { worktreeNum: 1, branch: 'feature-1', repo: 'my-repo' },
          {
            callerKind: 'terminal-agent',
            originSessionId: null,
            isDesignatedOrchestrator: false,
            sandboxConfig: {
              status: 'resolved',
              config: {
                enabled: false,
                filesystem: {
                  denyRead: [],
                  allowRead: [],
                  allowWrite: [],
                  denyWrite: [
                    '/etc/claude-code/managed-settings.json',
                    '/etc/claude-code/managed-settings.d',
                    `${WORKTREE_PATH}/.claude/settings.local.json`,
                    `${WORKTREE_PATH}/.claude/settings.json`,
                    `${os.userInfo().homedir}/.claude/settings.json`,
                  ],
                },
                network: { allowedDomains: [], deniedDomains: [] },
                bashRules: { deny: [], allow: [], ask: [] },
              },
            },
            bashRules: { deny: [], allow: [], ask: [] },
          } satisfies CallerCommandContext,
          'alice',
        );
      });
    });
  });

  // --- callerSessionId threading (Issue #2335, CodeRabbit finding on PR #2335) ---
  //
  // `remove_worktree` runs with a live MCP caller; the REST delete route and
  // the async WORKTREE_DELETE job do not. The cleanup hook's caller-command
  // context must reflect that distinction instead of always logging
  // unattributed.

  describe('callerSessionId threading (Issue #2335)', () => {
    it('threads callerSessionId into the cleanup hook context when present', async () => {
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
      });

      const result = await deleteWorktree(
        {
          repoId: 'repo-1',
          worktreePath: WORKTREE_PATH,
          force: false,
          requestUsername: null,
          callerSessionId: 'some-caller-session',
        },
        deps,
      );

      expect(result.success).toBe(true);
      expect(mockExecuteHookCommand).toHaveBeenCalledWith(
        'echo cleanup',
        WORKTREE_PATH,
        { worktreeNum: 1, branch: 'feature-1', repo: 'my-repo' },
        await hookCallerContextFromOriginSession('some-caller-session', null, WORKTREE_PATH),
        null,
      );
    });

    it('falls back to the no-origin-session context when callerSessionId is omitted (REST delete / async job)', async () => {
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
      });

      const result = await deleteWorktree(
        {
          repoId: 'repo-1',
          worktreePath: WORKTREE_PATH,
          force: false,
          requestUsername: null,
        },
        deps,
      );

      expect(result.success).toBe(true);
      expect(mockExecuteHookCommand).toHaveBeenCalledWith(
        'echo cleanup',
        WORKTREE_PATH,
        { worktreeNum: 1, branch: 'feature-1', repo: 'my-repo' },
        await hookCallerContextFromOriginSession(null, null, WORKTREE_PATH),
        null,
      );
    });

    // Issue #2356: a deny rule resolved from the cleanup hook's worktree
    // settings.json surfaces a refusal through the hook result, without
    // blocking the surrounding delete. The real gate lives inside
    // `runCallerHookCommand` (exercised directly in
    // `caller-command-execution.test.ts`); this test proves (a) the
    // resolved context genuinely carries the deny rule for a cleanup hook,
    // and (b) a hook refusal never fails the surrounding delete.
    it('a deny rule resolved for the cleanup hook surfaces a refusal without blocking the delete', async () => {
      setupMemfs({
        [`${WORKTREE_PATH}/.claude/settings.json`]: JSON.stringify({
          permissions: { deny: ['Bash(echo cleanup)'] },
        }),
      });
      mockExecuteHookCommand.mockImplementation(async (_cmd, _cwd, _vars, context) => {
        try {
          assertBashPermissionAllowed('echo cleanup', context);
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
        return { success: true, output: 'ok' };
      });
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo cleanup' },
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.cleanupCommandResult).toEqual({
        success: false,
        error: expect.stringContaining("Blocked by this agent's Bash permission rule"),
      });
      const calledContext = mockExecuteHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: ['echo cleanup'], ask: [], allow: [] });
    });
  });

  // --- Session filtering ---

  it('only includes sessions matching the worktree path', async () => {
    const otherSession = buildWorktreeSession({
      id: 'sess-other',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: OTHER_WORKTREE_PATH,
    });

    // getAllSessions returns all sessions, but only matching ones should be processed
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, otherSession] });
    const result = await deleteWorktree(
      { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
      deps,
    );

    expect(result.success).toBe(true);
    expect(result.sessionIds).toEqual(['sess-1']);
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledTimes(1);
    expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-1');
  });

  // --- Paused sessions at the worktree path (Issue #2316) ---

  describe('paused sessions at the worktree path (Issue #2316)', () => {
    const PAUSED_WORKTREE_SESSION = buildWorktreeSession({
      id: 'sess-paused',
      repositoryName: 'my-repo',
      worktreeId: 'feature-1',
      locationPath: WORKTREE_PATH,
      activationState: 'hibernated',
      pausedAt: '2026-01-01T00:00:00.000Z',
    });

    it('a paused session at this path is force-deleted after a successful removal, and never killed', async () => {
      const deps = createMockDeps({ sessions: [], pausedSessions: [PAUSED_WORKTREE_SESSION] });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.sessionIds).toEqual(['sess-paused']);
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-paused');
      expect(deps.sessionManager.killSessionWorkers).not.toHaveBeenCalled();
    });

    it('a paused main-worktree session at this path refuses the removal, and nothing is deleted', async () => {
      const pausedMain = buildWorktreeSession({
        id: 'sess-paused-main',
        repositoryName: 'my-repo',
        worktreeId: 'main',
        locationPath: WORKTREE_PATH,
        isMainWorktree: true,
        activationState: 'hibernated',
        pausedAt: '2026-01-01T00:00:00.000Z',
      });
      const deps = createMockDeps({ sessions: [], pausedSessions: [pausedMain] });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('validation');
      expect(result.error).toContain('Cannot remove the main worktree');
      expect(mockRemoveWorktree).not.toHaveBeenCalled();
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).not.toHaveBeenCalled();
    });

    it('when the worktree removal fails, the paused row is preserved for retry', async () => {
      mockRemoveWorktree.mockImplementation(() =>
        Promise.resolve({ success: false, error: 'dirty worktree' }),
      );
      const deps = createMockDeps({ sessions: [], pausedSessions: [PAUSED_WORKTREE_SESSION] });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(false);
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).not.toHaveBeenCalled();
    });

    it('a live session and a paused session sharing the path are both deleted', async () => {
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        pausedSessions: [PAUSED_WORKTREE_SESSION],
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.sessionIds).toEqual(['sess-1', 'sess-paused']);
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-1');
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-paused');
      // Only the live session's workers are killed.
      expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledTimes(1);
      expect(deps.sessionManager.killSessionWorkers).toHaveBeenCalledWith('sess-1');
    });

    it('getAllPausedSessions returning nothing for this path changes nothing (regression guard)', async () => {
      const otherPathPaused = buildWorktreeSession({
        id: 'sess-paused-elsewhere',
        repositoryName: 'my-repo',
        worktreeId: 'feature-2',
        locationPath: OTHER_WORKTREE_PATH,
        activationState: 'hibernated',
        pausedAt: '2026-01-01T00:00:00.000Z',
      });
      const deps = createMockDeps({
        sessions: [DEFAULT_WORKTREE_SESSION],
        pausedSessions: [otherPathPaused],
      });

      const result = await deleteWorktree(
        { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.sessionIds).toEqual(['sess-1']);
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mock.calls).toEqual([['sess-1']]);
    });

    it('orphan path: a paused session at this unregistered path is also force-deleted after cleanup', async () => {
      const deps = createMockDeps({ sessions: [], pausedSessions: [PAUSED_WORKTREE_SESSION] });
      (deps.repositoryManager as { getRepository: () => undefined }).getRepository = () => undefined;

      const result = await deleteWorktree(
        { repoId: 'unregistered-repo', worktreePath: WORKTREE_PATH, force: false, requestUsername: null },
        deps,
      );

      expect(result.success).toBe(true);
      expect(result.sessionIds).toEqual(['sess-paused']);
      expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder).toHaveBeenCalledWith('sess-paused');
      expect(deps.sessionManager.killSessionWorkers).not.toHaveBeenCalled();
    });
  });
});

describe('deleteWorktree session deletion locks', () => {
  const second = buildWorktreeSession({
    id: 'sess-2',
    repositoryName: 'my-repo',
    worktreeId: 'feature-1',
    locationPath: WORKTREE_PATH,
  });
  const params = { repoId: 'repo-1', worktreePath: WORKTREE_PATH, force: true };

  beforeEach(() => {
    setupMemfs();
    _getDeletionsInProgress().clear();
    mockListWorktrees.mockReset();
    mockListWorktrees.mockImplementation(() => Promise.resolve({ worktrees: [], pathStatus: 'ok' }));
    mockExecuteHookCommand.mockReset();
    mockRemoveWorktree.mockReset();
    mockRemoveWorktree.mockImplementation(() => Promise.resolve({ success: true }));
    mockIsWorktreeOf.mockReset();
    mockIsWorktreeOf.mockImplementation(() => Promise.resolve(true));
    mockRemoveOrphanedWorktree.mockReset();
  });

  afterEach(() => {
    cleanupMemfs();
  });

  it('refuses before the cleanup command, the kill and the removal when one session is busy, and releases what it took', async () => {
    const deps = createMockDeps({
      sessions: [DEFAULT_WORKTREE_SESSION, second],
      repo: { name: 'my-repo', path: REPO_PATH, cleanupCommand: 'echo bye' },
    });
    deps.sessionManager.acquireSessionDeletionLock.mockImplementation((id: string) => id !== 'sess-2');

    const result = await deleteWorktree(params, deps);

    expect(result).toMatchObject({ success: false, errorType: 'conflict' });
    expect(mockListWorktrees).not.toHaveBeenCalled();
    expect(mockExecuteHookCommand).not.toHaveBeenCalled();
    expect(deps.sessionManager.killSessionWorkers).not.toHaveBeenCalled();
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(deps.sessionManager.releaseSessionDeletionLock.mock.calls).toEqual([['sess-1']]);
    expect(_getDeletionsInProgress().size).toBe(0);
  });

  // Failed on unmodified main (580daaa7): the error escaped `deleteWorktree`
  // and the first session's lock stayed held.
  it('answers a conflict with the pause message when one session is pausing, and releases what it took', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, second] });
    deps.sessionManager.acquireSessionDeletionLock.mockImplementation((id: string) => {
      if (id === 'sess-2') throw new SessionPausingError(id);
      return true;
    });

    const result = await deleteWorktree(params, deps);

    expect(result).toEqual({ success: false, errorType: 'conflict', error: 'Session sess-2 is pausing' });
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(deps.sessionManager.releaseSessionDeletionLock.mock.calls).toEqual([['sess-1']]);
    expect(_getDeletionsInProgress().size).toBe(0);
  });

  // Failed on unmodified main (580daaa7): the first session's lock stayed held.
  it('rethrows any other acquire failure after releasing what it took', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, second] });
    deps.sessionManager.acquireSessionDeletionLock.mockImplementation((id: string) => {
      if (id === 'sess-2') throw new Error('boom');
      return true;
    });

    await expect(deleteWorktree(params, deps)).rejects.toThrow('boom');

    expect(deps.sessionManager.releaseSessionDeletionLock.mock.calls).toEqual([['sess-1']]);
    expect(_getDeletionsInProgress().size).toBe(0);
  });

  it('releases every lock when the worktree removal fails', async () => {
    mockRemoveWorktree.mockImplementation(() => Promise.resolve({ success: false, error: 'busy' }));
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION, second] });

    const result = await deleteWorktree(params, deps);

    expect(result.success).toBe(false);
    expect(deps.sessionManager.releaseSessionDeletionLock.mock.calls).toEqual([['sess-1'], ['sess-2']]);
  });

  it('force-deletes a session that left memory during the removal', async () => {
    const live = [DEFAULT_WORKTREE_SESSION];
    const deps = createMockDeps({ sessions: live });
    mockRemoveWorktree.mockImplementation(async () => {
      live.length = 0;
      return { success: true };
    });

    await deleteWorktree(params, deps);

    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mock.calls).toEqual([['sess-1']]);
  });

  it('locks and deletes a session that left memory while the paused list was being read, in neither later read', async () => {
    const deps = createMockDeps();
    deps.sessionManager.getAllSessions.mockImplementationOnce(() => [DEFAULT_WORKTREE_SESSION]);

    const result = await deleteWorktree(params, deps);

    expect(result.sessionIds).toEqual(['sess-1']);
    expect(deps.sessionManager.acquireSessionDeletionLock.mock.calls).toEqual([['sess-1']]);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mock.calls).toEqual([['sess-1']]);
  });

  it('deletes the row of a session that a pause takes out of memory right after it was read as live', async () => {
    const deps = createMockDeps({ sessions: [DEFAULT_WORKTREE_SESSION] });
    // What a memory-only delete answers once the pause has removed the session:
    // nothing to delete, and the row stays.
    Object.assign(deps.sessionManager, {
      deleteSessionAsDeletionLockHolder: mock((_id: string) => Promise.resolve(false)),
    });

    await deleteWorktree(params, deps);

    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mock.calls).toEqual([['sess-1']]);
  });

  it('kills the workers of a session that was listed as paused but is live once locked', async () => {
    const paused = [DEFAULT_WORKTREE_SESSION];
    const deps = createMockDeps({ pausedSessions: paused });
    deps.sessionManager.getSession.mockImplementation((id: string) => paused.find((s) => s.id === id));

    await deleteWorktree(params, deps);

    expect(deps.sessionManager.killSessionWorkers.mock.calls).toEqual([['sess-1']]);
    expect(deps.sessionManager.forceDeleteSessionAsDeletionLockHolder.mock.calls).toEqual([['sess-1']]);
  });
});

describe('deleteWorktree: status diagnostic after a failed removal', () => {
  let home: string;
  let worktreePath: string;
  let originalHome: string | undefined;
  let originalAuthMode: typeof serverConfig.AUTH_MODE;

  function setAuthMode(mode: typeof serverConfig.AUTH_MODE): void {
    (serverConfig as { AUTH_MODE: string }).AUTH_MODE = mode;
  }

  beforeEach(() => {
    setupMemfs();
    resetGitMocks();
    _getDeletionsInProgress().clear();
    originalHome = process.env.AGENT_CONSOLE_HOME;
    originalAuthMode = serverConfig.AUTH_MODE;

    // A real repository on disk (created by a subprocess, so memfs does not
    // apply), so that a status read of this path would succeed.
    home = `${os.tmpdir()}/deletion-status-${crypto.randomUUID()}`;
    process.env.AGENT_CONSOLE_HOME = home;
    worktreePath = `${home}/repositories/my-repo/worktrees/wt-1`;
    const init = Bun.spawnSync(['git', 'init', '--quiet', worktreePath], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    expect(init.exitCode).toBe(0);

    mockIsWorktreeOf.mockReset();
    mockIsWorktreeOf.mockImplementation(() => Promise.resolve(true));
    mockRemoveWorktree.mockReset();
    mockRemoveWorktree.mockImplementation(() => Promise.resolve({ success: false, error: 'Permission denied' }));
    mockGit.git.mockImplementation(() => Promise.resolve('status output'));
  });

  afterEach(() => {
    setAuthMode(originalAuthMode);
    if (originalHome === undefined) delete process.env.AGENT_CONSOLE_HOME;
    else process.env.AGENT_CONSOLE_HOME = originalHome;
    Bun.spawnSync(['rm', '-rf', home]);
    cleanupMemfs();
  });

  function remove(requestUsername: string | null) {
    return deleteWorktree({ repoId: 'repo-1', worktreePath, force: true, requestUsername }, createMockDeps());
  }

  it("reads the status as the requester's account", async () => {
    setAuthMode('multi-user');

    const result = await remove('alice');

    expect(mockGit.git.mock.calls).toEqual([[['status'], worktreePath, undefined, 'alice']]);
    expect(result.gitStatus).toBe('status output');
  });

  it('skips the status read in multi-user mode when there is no requester', async () => {
    setAuthMode('multi-user');

    const result = await remove(null);

    expect(mockGit.git).not.toHaveBeenCalled();
    expect(result.gitStatus).toBeUndefined();
    expect(result.error).toBe('Permission denied');
  });

  it('reads the status directly in single-user mode when there is no requester', async () => {
    setAuthMode('none');

    const result = await remove(null);

    expect(mockGit.git.mock.calls).toEqual([[['status'], worktreePath, undefined, null]]);
    expect(result.gitStatus).toBe('status output');
  });

  it('keeps the removal error when the status read fails', async () => {
    setAuthMode('multi-user');
    mockGit.git.mockImplementation(() => Promise.reject(new Error('status failed')));

    const result = await remove('alice');

    expect(mockGit.git).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Permission denied');
    expect(result.gitStatus).toBeUndefined();
  });
});

describe('findSessionsAtPath', () => {
  it('returns the live and the paused sessions at the path, and no other', async () => {
    const at = (id: string, locationPath: string) => ({ ...DEFAULT_WORKTREE_SESSION, id, locationPath });
    const sessionManager = createMockSessionManager(
      [at('live', WORKTREE_PATH), at('live-elsewhere', '/elsewhere')],
      [at('paused', WORKTREE_PATH), at('paused-elsewhere', '/elsewhere')],
    );

    const found = await findSessionsAtPath(sessionManager, WORKTREE_PATH);

    expect(found.map((session) => session.id)).toEqual(['live', 'paused']);
  });
});
