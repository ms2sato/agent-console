import { describe, it, expect, beforeEach, afterEach, mock, spyOn, setSystemTime, jest } from 'bun:test';
import * as fs from 'fs';
import { JOB_TYPES } from '@agent-console/shared';
import type { AgentWorker, CreateSessionRequest, CreateWorkerParams, Session, Worker } from '@agent-console/shared';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { setupMemfs, cleanupMemfs, createMockGitRepoFiles } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { defaultRepositoryLookup, defaultRepositoryEnvLookup, makeRepositoryEnvLookup, repositoryLookupFromSlug } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { AgentManager, CLAUDE_CODE_AGENT_ID } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { RepositoryNotFoundError, SessionDeletingError, SessionFolderUnavailableError, ValidationError } from '../../lib/errors.js';
import type { PersistedWorker } from '../../repositories/persisted-types.js';
import { JobQueue } from '../../jobs/index.js';
import type { PtyProvider, PtySpawnOptions } from '../../lib/pty-provider.js';
import { SingleUserMode } from '../user-mode.js';
import { WorkerManager } from '../worker-manager.js';
import type { UserMode, PtySpawnRequest } from '../user-mode.js';
import { PtyMessageInjectionService } from '../pty-message-injection-service.js';
// Type-only: the suite loads SessionManager dynamically (fresh module per test),
// but the R1 return-type pin below needs the static type.
import type { SessionManager } from '../session-manager.js';
import type { RepositoryLookup } from '../repository-lookup-types.js';
import { UsernameLookupService } from '../username-lookup.js';
import type { UserRepository } from '../../repositories/user-repository.js';
import type { AuthUser, EmbeddedAgentDefinition } from '@agent-console/shared';
import type { SpawnAsUserFn, SpawnAsUserOpts, runAsUser, RunAsUserOpts } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeFileSink, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import * as os from 'os';
import type { LookupOsUserFn } from '../os-user-lookup.js';
import type { sweepOrphanProcesses } from '../orphan-process-sweeper.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { isInternalPtyWorker } from '../worker-types.js';
import { EmbeddedMessageDeliveryError } from '../embedded-agent-worker-service.js';
import { composeEmbeddedAgentDeliveryText } from '../session-manager.js';
import {
  hookCallerContextFromOriginSession,
  assertBashPermissionAllowed,
  type CallerCommandContext,
} from '../caller-command-execution.js';
import { buildPtyNotificationText, type PtyNotificationParams } from '../../lib/pty-notification.js';
import type { McpServerPermissionRow } from '../../repositories/mcp-server-permission-repository.js';
import type { McpPermissionScope } from '../../lib/mcp-server-permissions.js';
import { serverConfig } from '../../lib/server-config.js';
import { createTestSessionRepository } from '../../__tests__/utils/test-session-repository.js';
import { rootLogger } from '../../lib/logger.js';

// Test config directory
const TEST_CONFIG_DIR = '/test/config';

// Test JobQueue instance (created fresh for each test)
let testJobQueue: JobQueue | null = null;

// Create mock PTY factory (will be reset in beforeEach)
const ptyFactory = createMockPtyFactory(10000);

let importCounter = 0;
let agentManager: AgentManager;

describe('SessionManager', () => {
  // SessionManager delegates to extracted services: SessionInitializationService,
  // SessionMetadataService, SessionPauseResumeService, SessionDeletionService,
  // SessionConverterService. These tests verify the delegation works correctly.

  beforeEach(async () => {
    // Close any existing database connection first
    await closeDatabase();

    // Setup memfs with config directory structure
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;

    // Initialize in-memory database (bypasses native file operations)
    await initializeDatabase(':memory:');

    // Create a test JobQueue with the shared database connection
    testJobQueue = new JobQueue(getDatabase());

    // Reset process mock and mark current process as alive
    // This ensures sessions created with serverPid=process.pid are not cleaned up
    resetProcessMock();
    mockProcess.markAlive(process.pid);

    // Reset PTY factory
    ptyFactory.reset();

    // Reset git mocks to default implementations
    resetGitMocks();

    // Create AgentManager for dependency injection
    const db = getDatabase();
    agentManager = await AgentManager.create(new SqliteAgentRepository(db));
  });

  afterEach(async () => {
    // Clean up test JobQueue
    if (testJobQueue) {
      await testJobQueue.stop();
      testJobQueue = null;
    }
    await closeDatabase();
    cleanupMemfs();
  });

  // Mock pathExists that always returns true (test paths don't exist on real filesystem)
  const mockPathExists = async (_path: string): Promise<boolean> => true;

  // Helper to get fresh module instance with DI using the factory pattern
  async function getSessionManager(extraOptions: Record<string, unknown> = {}) {
    const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
    // Use the factory pattern for async initialization with jobQueue
    return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: mockPathExists,
      jobQueue: testJobQueue,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: defaultRepositoryEnvLookup,
      ...extraOptions,
    });
  }

  // Helper to simulate server restart
  // Marks current process as dead and creates a new SessionManager instance
  // that loads sessions from persistence (mimicking server restart behavior)
  async function simulateServerRestart() {
    mockProcess.markDead(process.pid);
    return getSessionManager();
  }

  describe('factory pattern', () => {
    it('should only be instantiable via SessionManager.create()', async () => {
      const manager = await getSessionManager();
      expect(manager).toBeDefined();
    });
  });

  describe('getWorkerRepositoryEnvVars', () => {
    const repositoryEnvLookup = {
      ...defaultRepositoryEnvLookup,
      getRepositoryInfo: () => ({ name: 'test-repo', path: '/test/repo', envVars: 'CLAUDE_CONFIG_DIR=/srv/claude' }),
    };

    it('gives what a PTY worker gets, also while the session is paused', async () => {
      const manager = await getSessionManager({ repositoryEnvLookup });
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      expect(await manager.getWorkerRepositoryEnvVars(session.id)).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude' });

      await manager.pauseSession(session.id, 'user');

      expect(manager.getSession(session.id)).toBeUndefined();
      expect(await manager.getWorkerRepositoryEnvVars(session.id)).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude' });
    });

    it('is empty for a session there is none of', async () => {
      const manager = await getSessionManager({ repositoryEnvLookup });

      expect(await manager.getWorkerRepositoryEnvVars('absent')).toEqual({});
    });
  });

  describe('createSession data-scope persistence', () => {
    it('persists (scope=repository, slug=<name>) for worktree sessions', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted).not.toBeNull();
      expect(persisted!.dataScope).toBe('repository');
      expect(persisted!.dataScopeSlug).toBe('test-repo');
      expect(persisted!.recoveryState).toBe('healthy');
    });

    it('persists (scope=quick, slug=null) for quick sessions', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted).not.toBeNull();
      expect(persisted!.dataScope).toBe('quick');
      expect(persisted!.dataScopeSlug).toBeNull();
      expect(persisted!.recoveryState).toBe('healthy');
    });

    it('throws RepositoryNotFoundError and persists no row when repository is unknown', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        // Lookup returns undefined for every id — creation must fail fast.
        repositoryLookup: repositoryLookupFromSlug(async () => undefined),
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const sessionsBefore = await manager.getSessionRepository().findAll();

      await expect(manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'nope',
        worktreeId: 'main',
        agentId: 'claude-code',
      })).rejects.toThrow('Repository not found');

      const sessionsAfter = await manager.getSessionRepository().findAll();
      expect(sessionsAfter.length).toBe(sessionsBefore.length);
    });
  });

  // ===========================================================================
  // Issue #1300: session creation's frozen dataScopeSlug converges with the
  // worktree/template placement derivation (org/repo from the repository's
  // git remote). Wired through the REAL RepositoryManager.getRepositorySlug
  // -> deriveRepositorySlug chain (not a test-only stub), so these tests
  // exercise the production single-writer chain end to end -- this is the
  // I-2 fix itself (S2 item 3).
  // ===========================================================================

  describe('createSession dataScopeSlug derivation (Issue #1300)', () => {
    const REMOTE_REPO_DIR = '/test/remote-repo';

    async function getRepositoryManagerForTest() {
      const module = await import(`../repository-manager.js?v=${++importCounter}`);
      return module.RepositoryManager.create({ jobQueue: testJobQueue });
    }

    async function getSessionManagerWithRealRepositoryLookup(repositoryManager: {
      getRepositorySlug: (id: string) => Promise<string | undefined>;
    }) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: repositoryLookupFromSlug((id: string) => repositoryManager.getRepositorySlug(id)),
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
    }

    // T1 (bug-polarity): fails against today's unmodified code, which
    // freezes dataScopeSlug as the flat repository name (`repo.name`)
    // regardless of whether the repository has a remote.
    it('freezes dataScopeSlug as org/repo for a remote-backed repository (bug-polarity)', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(REMOTE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('acme/remote-repo'));

      const repositoryManager = await getRepositoryManagerForTest();
      const repo = await repositoryManager.registerRepository(REMOTE_REPO_DIR);
      // The bug this test guards against: repo.name is the flat basename,
      // NOT the org/repo shape -- if createSession derived from repo.name
      // (today's behavior) instead of calling deriveRepositorySlug, this
      // assertion's premise (they differ) would be vacuous.
      expect(repo.name).toBe('remote-repo');

      const manager = await getSessionManagerWithRealRepositoryLookup(repositoryManager);
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: repo.id,
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted!.dataScopeSlug).toBe('acme/remote-repo');
    });

    // T2 (invariant): local-only repo -> basename slug, byte-identical to
    // today's behavior. Catches the helper's fallback accidentally becoming
    // something other than path.basename, or the derivation throwing when
    // no remote is configured.
    it('freezes dataScopeSlug as the repository basename for a local-only repository (invariant)', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(REMOTE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation((_repoPath: string, fallback: string) => Promise.resolve(fallback));

      const repositoryManager = await getRepositoryManagerForTest();
      const repo = await repositoryManager.registerRepository(REMOTE_REPO_DIR);
      expect(repo.name).toBe('remote-repo');

      const manager = await getSessionManagerWithRealRepositoryLookup(repositoryManager);
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: repo.id,
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted!.dataScopeSlug).toBe('remote-repo');
    });

    // T4 (S1 totality + sanitization polarity): even though
    // deriveRepositorySlug itself is total and never returns a hostile
    // value in production, createSession's own isValidSlug guard
    // (session-manager.ts, pre-existing) must still reject a hostile value
    // rather than silently persist a traversal-shaped slug, if the
    // repositoryLookup ever returned one. This proves the async migration
    // introduced no new rejection route AROUND that guard (Q14): the
    // rejection is still a controlled InvalidSessionDataScopeError, not an
    // unhandled exception or a persisted traversal path.
    it('rejects session creation via the existing slug validator when the resolved slug is hostile', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(REMOTE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      // Simulates a hostile value reaching the repositoryLookup boundary
      // (never happens with the real deriveRepositorySlug, which validates
      // internally) to confirm createSession's own guard still catches it.
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('../etc'));

      const repositoryManager = await getRepositoryManagerForTest();
      const repo = await repositoryManager.registerRepository(REMOTE_REPO_DIR);

      const manager = await getSessionManagerWithRealRepositoryLookup(repositoryManager);
      const sessionsBefore = await manager.getSessionRepository().findAll();

      await expect(manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: repo.id,
        worktreeId: 'main',
        agentId: 'claude-code',
      })).rejects.toThrow();

      const sessionsAfter = await manager.getSessionRepository().findAll();
      expect(sessionsAfter.length).toBe(sessionsBefore.length);
    });

    // T3 (invariant -- the frozen-slug property the forward-only ruling
    // rests on): once a session's dataScopeSlug is persisted at creation
    // time, its resolved data directory never re-derives from the
    // repository's current remote state. This is what makes the
    // forward-only fix safe -- draining flat directories naturally as
    // their sessions are deleted, rather than migrating them, depends on
    // existing sessions never picking up a new derivation on a later read.
    it('resolves an existing session\'s data directory from its frozen slug, never re-deriving on read', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(REMOTE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('org-a/remote-repo'));

      const repositoryManager = await getRepositoryManagerForTest();
      const repo = await repositoryManager.registerRepository(REMOTE_REPO_DIR);
      const manager = await getSessionManagerWithRealRepositoryLookup(repositoryManager);

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: repo.id,
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const resolverBefore = manager.getPathResolverForSessionId(session.id);
      expect(resolverBefore?.getOutputsDir()).toContain('org-a/remote-repo');

      // Simulate the repository's remote changing after session creation
      // (e.g. the remote was reconfigured, or the repo was re-registered
      // pointing at a different org). Per the forward-only ruling, this
      // MUST NOT affect the already-created session's resolved path.
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('org-b/remote-repo'));

      const resolverAfter = manager.getPathResolverForSessionId(session.id);
      expect(resolverAfter?.getOutputsDir()).toContain('org-a/remote-repo');
      expect(resolverAfter?.getOutputsDir()).not.toContain('org-b/remote-repo');
    });

    // Trusted-root walker (docs/design/session-data-path.md section 2): the
    // resolver the session manager hands out carries `configDir` itself as
    // its trusted root -- the SAME value the base was computed from -- so
    // every writer walks `<configDir>/repositories/<slug>/...` from the
    // real data root, not from some ancestor of the base or from `/`.
    // Measured: passing `path.dirname(base)` as the root instead (a
    // plausible "the directory containing the base" mistake, which for the
    // `org-a/remote-repo` slug is `<configDir>/repositories/org-a`, NOT
    // `configDir`) fails this pin on the equality; passing `'/'` fails it
    // too.
    it('hands out a resolver whose trusted root is configDir, the same root the base was derived from', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(REMOTE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('org-a/remote-repo'));

      const repositoryManager = await getRepositoryManagerForTest();
      const repo = await repositoryManager.registerRepository(REMOTE_REPO_DIR);
      const manager = await getSessionManagerWithRealRepositoryLookup(repositoryManager);

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: repo.id,
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      const resolver = manager.getPathResolverForSessionId(session.id);
      expect(resolver).not.toBeNull();
      expect(resolver!.getTrustedRoot()).toBe(TEST_CONFIG_DIR);
      expect(resolver!.getBaseDir()).toBe(`${TEST_CONFIG_DIR}/repositories/org-a/remote-repo`);
    });
  });

  // ===========================================================================
  // Repository unregister vs. concurrent worktree-session creation: the two
  // serialize on the per-repository lock, and the repository row's absence
  // is the durable "unregister in progress" marker. Wired through the REAL
  // RepositoryManager and the REAL SessionManager; the only seam is the job
  // queue's `enqueue`, parked on a deferred so the unregister is held
  // deterministically between its in-use check and its row deletion.
  // ===========================================================================

  describe('repository unregister vs. concurrent worktree creation', () => {
    const RACE_REPO_DIR = '/test/race-repo';

    async function getRaceFixtures() {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        ...createMockGitRepoFiles(RACE_REPO_DIR),
      });
      mockGit.deriveRepositorySlug.mockReset();
      mockGit.deriveRepositorySlug.mockImplementation(() => Promise.resolve('acme/race-repo'));

      const repoModule = await import(`../repository-manager.js?v=${++importCounter}`);
      const repositoryManager = await repoModule.RepositoryManager.create({ jobQueue: testJobQueue });
      const repo = await repositoryManager.registerRepository(RACE_REPO_DIR);

      // The real RepositoryManager's lock, not the lock-free double.
      const repositoryLookup: RepositoryLookup = {
        getRepositorySlug: (id) => repositoryManager.getRepositorySlug(id),
        withRegisteredRepository: (id, fn) => repositoryManager.withRegisteredRepository(id, () => fn()),
      };
      const sessionModule = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager: SessionManager = await sessionModule.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
      return { repositoryManager, repo, manager };
    }

    function worktreeRequest(repositoryId: string): CreateSessionRequest {
      return {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId,
        worktreeId: 'main',
        agentId: 'claude-code',
      };
    }

    it('rejects a creation that starts while unregister is parked past its in-use check, leaving no orphan session row', async () => {
      const { repositoryManager, repo, manager } = await getRaceFixtures();

      let releaseEnqueue!: () => void;
      const enqueueGate = new Promise<void>((resolve) => { releaseEnqueue = resolve; });
      let markEnqueueSeen!: () => void;
      const enqueueSeen = new Promise<void>((resolve) => { markEnqueueSeen = resolve; });
      const realEnqueue = testJobQueue!.enqueue.bind(testJobQueue!);
      spyOn(testJobQueue!, 'enqueue').mockImplementation(async (type, payload, options) => {
        markEnqueueSeen();
        await enqueueGate;
        return realEnqueue(type, payload, options);
      });

      const unregisterPromise = repositoryManager.unregisterRepository(repo.id);
      // Unregister is now parked inside the per-repository lock, past the
      // in-use check, with the row not yet deleted.
      await enqueueSeen;

      const createPromise = manager.createSession(worktreeRequest(repo.id));
      const createSettled = createPromise.then(() => 'settled', () => 'settled');
      // Unfixed, creation completes while unregister is parked; fixed, it
      // is queued behind the lock and does not settle until release.
      await Promise.race([createSettled, new Promise((resolve) => setTimeout(resolve, 100))]);
      releaseEnqueue();

      const [unregisterResult, createResult] = await Promise.allSettled([unregisterPromise, createPromise]);

      const rows = await manager.getSessionRepository().findAll();
      const orphanRows = rows.filter((row) => row.type === 'worktree' && row.repositoryId === repo.id);
      expect({
        unregister: unregisterResult.status === 'fulfilled' ? unregisterResult.value : unregisterResult.status,
        create: createResult.status,
        repositoryStillRegistered: repositoryManager.getRepository(repo.id) !== undefined,
        orphanSessionRows: orphanRows.length,
      }).toEqual({
        unregister: true,
        create: 'rejected',
        repositoryStillRegistered: false,
        orphanSessionRows: 0,
      });
      expect((createResult as PromiseRejectedResult).reason).toBeInstanceOf(RepositoryNotFoundError);
      expect((createResult as PromiseRejectedResult).reason.message).toContain('Repository not found');
    });

    it('control: the same creation with no concurrent unregister succeeds, so the lock is not simply blocking creation', async () => {
      const { repositoryManager, repo, manager } = await getRaceFixtures();

      const session = await manager.createSession(worktreeRequest(repo.id));

      expect(session.type).toBe('worktree');
      expect(repositoryManager.getRepository(repo.id)).toBeDefined();
      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted).not.toBeNull();
    });
  });

  // ===========================================================================
  // Issue #1301: single writer for the "inactive" half of the
  // unregister-repository in-use gate. Excludes sessions active in memory,
  // includes persisted worktree sessions for the repository (paused, or any
  // other row not currently active), excludes quick sessions and sessions
  // for other repositories.
  // ===========================================================================

  describe('getInactiveSessionsUsingRepository (Issue #1301)', () => {
    it('returns only the persisted worktree session, excluding the active one and sessions from other repos/types', async () => {
      const manager = await getSessionManager();

      // Active (in-memory) worktree session for repo-1 -- must be excluded.
      const activeSession = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/active',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      // Directly persist a second, PAUSED worktree session for repo-1 --
      // not in memory, must be included.
      await manager.getSessionRepository().save({
        id: 'paused-session-1',
        type: 'worktree',
        locationPath: '/test/paused',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        serverPid: null,
        pausedAt: '2026-01-01T00:05:00.000Z',
      });

      // Persisted quick session -- wrong type, must be excluded.
      await manager.getSessionRepository().save({
        id: 'quick-session-1',
        type: 'quick',
        locationPath: '/test/quick',
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        serverPid: null,
      });

      // Persisted worktree session for a DIFFERENT repository -- must be
      // excluded.
      await manager.getSessionRepository().save({
        id: 'other-repo-session-1',
        type: 'worktree',
        locationPath: '/test/other-repo',
        repositoryId: 'repo-2',
        worktreeId: 'main',
        createdAt: '2026-01-01T00:00:00.000Z',
        workers: [],
        serverPid: null,
      });

      const inactive = await manager.getInactiveSessionsUsingRepository('repo-1');

      expect(inactive.map((s) => s.id)).toEqual(['paused-session-1']);
      expect(inactive.every((s) => s.id !== activeSession.id)).toBe(true);
    });

    it('returns an empty array when there are no inactive sessions for the repository', async () => {
      const manager = await getSessionManager();

      const inactive = await manager.getInactiveSessionsUsingRepository('repo-1');

      expect(inactive).toEqual([]);
    });
  });

  describe('createSession', () => {
    it('has the settings of the new session checked, without waiting for it (Issue #2440)', async () => {
      const checkInBackground = mock((_trigger: string, _target: unknown) => {});
      const manager = await getSessionManager({ sandboxSettingsCheck: { checkInBackground, reportInspection: () => {} } });

      await manager.createSession({ type: 'quick', locationPath: '/test/path' });

      expect(checkInBackground).toHaveBeenCalledTimes(1);
      expect(checkInBackground.mock.calls[0]![0]).toBe('other');
    });

    it('marks the sessions isManagedSession names with managedByConfig', async () => {
      const manager = await getSessionManager({ isManagedSession: () => true });

      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path' });

      expect(session.managedByConfig).toBe(true);
    });

    it('should create a new worktree session with correct properties', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request);

      expect(session.id).toBeDefined();
      expect(session.type).toBe('worktree');
      expect(session.locationPath).toBe('/test/path');
      if (session.type === 'worktree') {
        expect(session.repositoryId).toBe('repo-1');
        // Resolved via the default repository lookup configured in this test suite.
        expect(session.repositoryName).toBe('test-repo');
        expect(session.worktreeId).toBe('main');
      }
      expect(session.status).toBe('active');
      // createSession creates both agent and git-diff workers
      expect(session.workers.length).toBe(2);
      expect(session.workers.some((w: Worker) => w.type === 'agent')).toBe(true);
      expect(session.workers.some((w: Worker) => w.type === 'git-diff')).toBe(true);
    });

    it('forwards model to the initial agent worker when the resolved agent supports it (Issue #1541)', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        model: 'claude-opus-4-6',
      };

      const session = await manager.createSession(request);

      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent');
      expect(agentWorker).toBeDefined();

      // model is not part of the public Worker/AgentWorker wire shape (it
      // drives PTY spawn, not client display) -- verify the persisted
      // representation instead of the public session response.
      const persisted = await manager.getSessionRepository().findById(session.id);
      const persistedAgentWorker = persisted!.workers.find((w: PersistedWorker) => w.type === 'agent');
      expect(persistedAgentWorker).toBeDefined();
      expect(persistedAgentWorker && persistedAgentWorker.type === 'agent' ? persistedAgentWorker.model : undefined).toBe('claude-opus-4-6');
    });

    it('rejects model for the initial agent worker when the resolved agent does not support it (Issue #1541)', async () => {
      const manager = await getSessionManager();

      // The builtin's real commandTemplate ('claude {{model:+--model}}{{prompt}}')
      // supports model but not reasoningEffort -- register an agent with
      // neither to prove the validation reaches session creation's initial
      // worker, not just the add-worker path.
      const incapableAgent = await agentManager.registerAgent({
        name: 'Incapable Agent',
        commandTemplate: 'echo {{prompt}}',
      });

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: incapableAgent.id,
        reasoningEffort: 'high',
      };

      await expect(manager.createSession(request)).rejects.toThrow(/reasoningEffort/);
    });

    it('should create a worktree session with parentSessionId and parentWorkerId', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
        parentSessionId: 'parent-sess-123',
        parentWorkerId: 'parent-wkr-456',
      };

      const session = await manager.createSession(request);

      expect(session.parentSessionId).toBe('parent-sess-123');
      expect(session.parentWorkerId).toBe('parent-wkr-456');
    });

    it('should set createdBy from SessionCreationContext', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request, { createdBy: 'user-abc' });

      expect(session.createdBy).toBe('user-abc');
    });

    it('should set both createdBy and initiatedBy when shared (cross-user) context is given', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request, {
        createdBy: 'shared-account-user-id',
        initiatedBy: 'caller-user-id',
      });

      expect(session.createdBy).toBe('shared-account-user-id');
      expect(session.initiatedBy).toBe('caller-user-id');

      // The persisted row carries both fields too.
      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted).not.toBeNull();
      expect(persisted!.createdBy).toBe('shared-account-user-id');
      expect(persisted!.initiatedBy).toBe('caller-user-id');
    });

    it('should leave initiatedBy undefined for personal sessions (current behaviour preserved)', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'caller-user-id' },
      );

      expect(session.createdBy).toBe('caller-user-id');
      expect(session.initiatedBy).toBeUndefined();

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted!.initiatedBy).toBeUndefined();
    });

    // SessionCreationContext.sshAuthSockFallback is carried into the
    // in-memory session and then re-emitted as `request.sshAuthSockFallback`
    // when the lifecycle spawns the initial agent worker. Public Session
    // does not surface the field (in-memory only, not persisted), so we
    // verify propagation by intercepting UserMode.spawnPty and asserting
    // the captured request shape. Detailed shell-shape behavior of the
    // field at the elevated branch is covered separately in
    // elevation-args.test.ts and multi-user-mode.test.ts.
    it('forwards sshAuthSockFallback from context through to UserMode.spawnPty.request', async () => {
      // Build a wrapping UserMode that captures the spawn request and
      // delegates to a real SingleUserMode underneath so the rest of
      // createSession orchestration (worker setup, file init) still runs.
      const inner = new SingleUserMode(ptyFactory.provider, {
        id: 'test-user-id',
        username: 'testuser',
        homeDir: '/home/testuser',
      });
      const captured: { requests: PtySpawnRequest[] } = { requests: [] };
      const wrappingUserMode: UserMode = {
        authenticate: (resolveToken) => inner.authenticate(resolveToken),
        login: (u, p) => inner.login(u, p),
        spawnPty: (req) => {
          captured.requests.push(req);
          return inner.spawnPty(req);
        },
      };

      // Reuse the same factory but with the wrapping UserMode injected.
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: wrappingUserMode,
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        {
          createdBy: 'caller-user-id',
          sshAuthSockFallback: '/home/caller/.1password/agent.sock',
        },
      );

      // The agent worker spawn must have happened, with the field forwarded.
      const agentReq = captured.requests.find((r) => r.type === 'agent');
      expect(agentReq).toBeDefined();
      expect(agentReq!.sshAuthSockFallback).toBe('/home/caller/.1password/agent.sock');
      expect(session.id).toBeDefined();
      expect(session.createdBy).toBe('caller-user-id');
    });

    it('should create a new quick session with correct properties', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request);

      expect(session.id).toBeDefined();
      expect(session.type).toBe('quick');
      expect(session.locationPath).toBe('/test/path');
      expect(session.status).toBe('active');
      // createSession creates both agent and git-diff workers
      expect(session.workers.length).toBe(2);
    });

    it('should persist session to storage', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      await manager.createSession(request);

      // Check persisted data
      const savedData = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedData.length).toBe(1);
      expect(savedData[0].locationPath).toBe('/test/path');
      expect(savedData[0].serverPid).toBeDefined();
    });

    it('should call onData callback when PTY outputs data', async () => {
      const manager = await getSessionManager();

      const onData = mock(() => {});
      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData,
        onExit: mock(() => {}),
      });

      // Simulate PTY output
      const pty = ptyFactory.instances[0];
      pty.simulateData('Hello World');

      // onData is called with (data, offset) where offset is the cumulative byte offset
      expect(onData).toHaveBeenCalledWith('Hello World', expect.any(Number), expect.any(Number));
    });

    it('should call onExit callback when PTY exits', async () => {
      const manager = await getSessionManager();

      const onExit = mock(() => {});
      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData: mock(() => {}),
        onExit,
      });

      // Simulate PTY exit
      const pty = ptyFactory.instances[0];
      pty.simulateExit(0);

      expect(onExit).toHaveBeenCalledWith(0, null, 'unexpected');
    });

    it('should buffer output for reconnection', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(request);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Simulate PTY output
      const pty = ptyFactory.instances[0];
      pty.simulateData('Line 1\n');
      pty.simulateData('Line 2\n');

      const buffer = manager.getWorkerOutputBuffer(session.id, workerId);
      expect(buffer).toBe('Line 1\nLine 2\n');
    });

    // ===========================================================================
    // Redesign of #1895/#1904 (CodeRabbit MAJOR finding): createSession used to
    // create the initial worker and the git-diff worker IN PARALLEL via
    // Promise.allSettled. Each worker's own createWorker call does its own
    // persistSession + onSessionUpdated broadcast in its epilogue, reaching
    // every /ws/app client -- including clients other than the one that made
    // the request. With two createWorker calls in flight at once, a sibling's
    // broadcast could expose a worker whose own PTY/subprocess activation was
    // still in progress, letting another client race
    // WorkerLifecycleManager.restoreWorker into activating the SAME worker a
    // second time concurrently. The fix makes createSession await the initial
    // worker's createWorker call to fully settle BEFORE even starting the
    // git-diff worker's createWorker call -- these tests pin that ordering and
    // its rollback behavior directly against SessionManager.createSession
    // (the ordering guarantee lives here now, not in WorkerLifecycleManager).
    // ===========================================================================

    it('[Issue #1895/#1904 redesign] does not even start the git-diff worker until the initial agent worker fully settles', async () => {
      const manager = await getSessionManager();

      let releaseActivation!: () => void;
      const activationGate = new Promise<void>((resolve) => {
        releaseActivation = resolve;
      });
      let notifyEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        notifyEntered = resolve;
      });

      // Prototype-level spies: SessionManager constructs its own internal
      // WorkerManager instance with no public accessor, so these hooks are
      // reached through WorkerManager.prototype rather than a captured
      // instance reference (contrast worker-lifecycle-manager.test.ts, which
      // has direct access to its own injected `workerManager` instance).
      const originalActivate = WorkerManager.prototype.activateAgentWorkerPty;
      const activateSpy = spyOn(WorkerManager.prototype, 'activateAgentWorkerPty').mockImplementation(
        function (this: WorkerManager, ...args: Parameters<typeof originalActivate>) {
          notifyEntered();
          return (async () => {
            await activationGate;
            return originalActivate.apply(this, args);
          })();
        },
      );
      const gitDiffSpy = spyOn(WorkerManager.prototype, 'initializeGitDiffWorker');

      try {
        const request: CreateSessionRequest = {
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        };

        const sessionPromise = manager.createSession(request);

        // Wait until the agent worker's own createWorker call has reached
        // its PTY-activation await. Under the OLD parallel design, the
        // git-diff worker's own createWorker call would already be racing
        // alongside it at this point.
        await entered;
        expect(gitDiffSpy).not.toHaveBeenCalled();

        releaseActivation();
        const session = await sessionPromise;

        expect(gitDiffSpy).toHaveBeenCalledTimes(1);
        expect(session.workers.map((w: Worker) => w.type)).toEqual(['agent', 'git-diff']);
      } finally {
        activateSpy.mockRestore();
        gitDiffSpy.mockRestore();
      }
    });

    it('[Issue #1895/#1904 redesign] does not even start the git-diff worker until the initial embedded-agent worker fully settles', async () => {
      // The embedded-agent branch has no PTY-activation await (Phase 1), so
      // this test cannot gate the same seam as the agent-worker test above.
      // It still has ONE async step before createWorker returns, though:
      // the shared epilogue's `await this.deps.persistSession(session)`
      // (worker-lifecycle-manager.ts), which calls
      // `this.sessionRepository.save(...)` (session-manager.ts's private
      // persistSession). Gating there distinguishes the two designs:
      //
      // - OLD parallel `Promise.allSettled([callEmbedded(), callGitDiff()])`:
      //   array-literal evaluation calls callEmbedded() first, which runs
      //   entirely synchronously (construct worker, sync epilogue parts,
      //   call persistSession -> save -> this gate's mock body runs
      //   synchronously up to its own `await saveGate`) -- only once that
      //   nested chain actually suspends does callEmbedded() return a
      //   pending promise to the array-literal evaluator, which THEN
      //   synchronously evaluates callGitDiff() -- so git-diff's
      //   createWorker/initializeGitDiffWorker call happens synchronously,
      //   in the SAME tick, before this test's `await entered` has a chance
      //   to run. By the time `await entered` resolves, the git-diff spy
      //   would already show 1 call under the old code.
      // - NEW sequential `await this.createWorker(embeddedParams); await
      //   this.createWorker(gitDiffParams);`: createSession awaits the
      //   first call directly (not as an array element), so it stays
      //   suspended on that single awaited promise until this gate releases
      //   it, and does not proceed to the second line until the first one's
      //   promise actually resolves. git-diff's call has NOT happened yet
      //   when `await entered` resolves.
      //
      // Verified empirically (not just reasoned through): temporarily
      // restoring the old Promise.allSettled shape in createSession and
      // running only this test makes it fail (git-diff spy shows 1 call
      // where the assertion expects 0) -- see the PR report for the pasted
      // failure.
      const STUB_EMBEDDED_DEF = {
        id: 'stub-embedded-agent-order',
        name: 'Stub Model',
        engine: 'openai-api' as const,
        isBuiltIn: false,
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        createdBy: 'test-user-id',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === STUB_EMBEDDED_DEF.id ? STUB_EMBEDDED_DEF : undefined),
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let notifyEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        notifyEntered = resolve;
      });

      const repo = manager.getSessionRepository();
      const originalSave = repo.save.bind(repo);
      let saveCallCount = 0;
      const saveSpy = spyOn(repo, 'save').mockImplementation(
        async (...args: Parameters<typeof originalSave>) => {
          saveCallCount++;
          if (saveCallCount === 1) {
            notifyEntered();
            await saveGate;
          }
          return originalSave(...args);
        },
      );
      const gitDiffSpy = spyOn(WorkerManager.prototype, 'initializeGitDiffWorker');

      try {
        const sessionPromise = manager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          embeddedAgentId: STUB_EMBEDDED_DEF.id,
        });

        // Wait until the embedded-agent worker's own createWorker call has
        // reached its persistSession/save await. Under the OLD parallel
        // design, the git-diff worker's own createWorker call would already
        // have happened (synchronously, same tick) by this point.
        await entered;
        expect(gitDiffSpy).not.toHaveBeenCalled();

        releaseSave();
        const session = await sessionPromise;

        expect(gitDiffSpy).toHaveBeenCalledTimes(1);
        expect(session.workers.map((w: Worker) => w.type)).toEqual(['embedded-agent', 'git-diff']);
      } finally {
        saveSpy.mockRestore();
        gitDiffSpy.mockRestore();
      }
    });

    it('[Issue #1895/#1904 redesign] rolls back the session and never attempts the git-diff worker when the initial worker activation fails', async () => {
      const manager = await getSessionManager();

      const activateSpy = spyOn(WorkerManager.prototype, 'activateAgentWorkerPty').mockImplementation(async () => {
        throw new Error('boom');
      });
      const gitDiffSpy = spyOn(WorkerManager.prototype, 'initializeGitDiffWorker');
      const originalDeleteSession = manager.deleteSession.bind(manager);
      const deleteSpy = spyOn(manager, 'deleteSession').mockImplementation(
        async (...args: Parameters<typeof originalDeleteSession>) => originalDeleteSession(...args),
      );

      try {
        const request: CreateSessionRequest = {
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        };

        await expect(manager.createSession(request)).rejects.toThrow('boom');

        // The git-diff worker's own createWorker call must never even
        // start: the initial worker's createWorker call rejects before
        // createSession reaches the point where it would start the second
        // (sequential, per the redesign) call.
        expect(gitDiffSpy).not.toHaveBeenCalled();
        expect(deleteSpy).toHaveBeenCalledTimes(1);

        const sessions = await manager.getSessionRepository().findAll();
        expect(sessions.length).toBe(0);
      } finally {
        activateSpy.mockRestore();
        gitDiffSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });

    it('[Issue #1895/#1904 redesign] rolls back the session when the git-diff worker creation fails after the initial worker succeeded (regression)', async () => {
      // Mirror of the test above: this direction of the rollback contract
      // predates the redesign (and predates #1904) -- it is a regression
      // check confirming the sequential rewrite did not alter it.
      const manager = await getSessionManager();

      const gitDiffSpy = spyOn(WorkerManager.prototype, 'initializeGitDiffWorker').mockImplementation(async () => {
        throw new Error('git-diff boom');
      });
      const originalDeleteSession = manager.deleteSession.bind(manager);
      const deleteSpy = spyOn(manager, 'deleteSession').mockImplementation(
        async (...args: Parameters<typeof originalDeleteSession>) => originalDeleteSession(...args),
      );

      try {
        const request: CreateSessionRequest = {
          type: 'quick',
          locationPath: '/test/path',
          agentId: 'claude-code',
        };

        await expect(manager.createSession(request)).rejects.toThrow('git-diff boom');

        expect(deleteSpy).toHaveBeenCalledTimes(1);

        const sessions = await manager.getSessionRepository().findAll();
        expect(sessions.length).toBe(0);
      } finally {
        gitDiffSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });
  });

  describe('createSession initial worker selection (Issue #1038)', () => {
    const STUB_EMBEDDED_DEF = {
      id: 'stub-embedded-agent',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    async function getSessionManagerWithEmbedded() {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === STUB_EMBEDDED_DEF.id ? STUB_EMBEDDED_DEF : undefined),
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
    }

    it('creates an embedded-agent initial worker when embeddedAgentId is set (no agentId)', async () => {
      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        embeddedAgentId: STUB_EMBEDDED_DEF.id,
      });

      // Initial worker is embedded-agent, not the terminal agent type; the
      // git-diff worker is still created alongside it.
      expect(session.workers.length).toBe(2);
      expect(session.workers.some((w: Worker) => w.type === 'agent')).toBe(false);
      const embeddedWorker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(embeddedWorker).toBeDefined();
      expect((embeddedWorker as Worker & { embeddedAgentId: string }).embeddedAgentId).toBe(
        STUB_EMBEDDED_DEF.id,
      );
      expect(session.workers.some((w: Worker) => w.type === 'git-diff')).toBe(true);
    });

    it('falls back to the default terminal agent worker when neither agentId nor embeddedAgentId is set', async () => {
      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
      });

      expect(session.workers.length).toBe(2);
      expect(session.workers.some((w: Worker) => w.type === 'embedded-agent')).toBe(false);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      expect((agentWorker as Worker & { agentId: string }).agentId).toBe(CLAUDE_CODE_AGENT_ID);
      expect(session.workers.some((w: Worker) => w.type === 'git-diff')).toBe(true);
    });

    it('still creates a terminal agent worker when only agentId is set (regression)', async () => {
      // Register a real, non-default agent so this test can distinguish
      // "explicit agentId forwards correctly" from "everything falls back
      // to default no matter what agentId is passed" -- a literal like
      // 'claude-code' is NOT a registered agent ID (the builtin is
      // registered as CLAUDE_CODE_AGENT_ID = 'claude-code-builtin') and
      // would silently pass via fallback-to-default, not via explicit
      // agentId forwarding.
      const customAgent = await agentManager.registerAgent({
        name: 'Custom Test Agent',
        commandTemplate: 'echo {{prompt}}',
      });

      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: customAgent.id,
      });

      expect(session.workers.length).toBe(2);
      expect(session.workers.some((w: Worker) => w.type === 'embedded-agent')).toBe(false);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent');
      expect(agentWorker).toBeDefined();
      expect((agentWorker as Worker & { agentId: string }).agentId).toBe(customAgent.id);
      expect(session.workers.some((w: Worker) => w.type === 'git-diff')).toBe(true);
    });

    it('rolls back the session when the initial worker creation fails (Issue #1060)', async () => {
      const manager = await getSessionManagerWithEmbedded();

      // 'dangling-nonexistent-id' is not STUB_EMBEDDED_DEF.id, so
      // WorkerLifecycleManager.createWorker rejects with ValidationError.
      await expect(
        manager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          embeddedAgentId: 'dangling-nonexistent-id',
        }),
      ).rejects.toThrow('Embedded agent definition not found');

      // No ghost session survives in memory.
      expect(manager.getAllSessions()).toHaveLength(0);

      // No orphaned persisted row (from the session itself or the
      // concurrently-created git-diff worker's persistSession call).
      const persisted = await manager.getSessionRepository().findAll();
      expect(persisted).toHaveLength(0);
    });
  });

  describe('createSession embeddedAgentId + model/reasoningEffort/contextWindowTokens (Issue #1554 -- validation moved to WorkerLifecycleManager.createWorker)', () => {
    // engine: 'openai-api' is capable:true for both model and reasoningEffort
    // in the production EMBEDDED_AGENT_ENGINE_PARAMETER_CAPABILITIES table
    // (embedded-agent-parameter-capabilities.ts) -- so, unlike the deleted
    // pre-flight blanket reject this describe block used to pin, these
    // params now REACH createSession successfully. The choke point's own
    // capability-table validation (including its DI-injectable incapable-row
    // path, unreachable through production data) is pinned at the
    // WorkerLifecycleManager layer -- see worker-lifecycle-manager.test.ts's
    // "createWorker: embedded-agent model/reasoningEffort/contextWindowTokens
    // validation" describe block. This block only pins that createSession's
    // initialWorkerParams forwarding (the session-manager-layer half of the
    // wiring) actually reaches the choke point rather than silently dropping
    // the value, and that the cross-field contextWindowTokens-without-model
    // rejection is visible all the way up through createSession.
    const STUB_EMBEDDED_DEF = {
      id: 'stub-embedded-agent',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    async function getSessionManagerWithEmbedded() {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === STUB_EMBEDDED_DEF.id ? STUB_EMBEDDED_DEF : undefined),
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
    }

    it('forwards a model override through createSession to the persisted embedded worker (single-writer pin: not silently dropped)', async () => {
      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        embeddedAgentId: STUB_EMBEDDED_DEF.id,
        model: 'opus',
      });

      const embeddedWorker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(embeddedWorker).toBeDefined();

      // model is not part of the public Worker/EmbeddedAgentWorker wire shape
      // (mirrors the terminal-agent test above) -- verify the persisted
      // representation instead.
      const persisted = await manager.getSessionRepository().findById(session.id);
      const persistedEmbeddedWorker = persisted!.workers.find((w: PersistedWorker) => w.type === 'embedded-agent');
      expect(persistedEmbeddedWorker).toBeDefined();
      expect(persistedEmbeddedWorker && persistedEmbeddedWorker.type === 'embedded-agent' ? persistedEmbeddedWorker.model : undefined).toBe('opus');
    });

    it('forwards a reasoningEffort override through createSession to the persisted embedded worker', async () => {
      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        embeddedAgentId: STUB_EMBEDDED_DEF.id,
        reasoningEffort: 'high',
      });

      const persisted = await manager.getSessionRepository().findById(session.id);
      const persistedEmbeddedWorker = persisted!.workers.find((w: PersistedWorker) => w.type === 'embedded-agent');
      expect(persistedEmbeddedWorker).toBeDefined();
      expect(persistedEmbeddedWorker && persistedEmbeddedWorker.type === 'embedded-agent' ? persistedEmbeddedWorker.reasoningEffort : undefined).toBe('high');
    });

    it('rejects contextWindowTokens without an accompanying model override, all the way up through createSession', async () => {
      const manager = await getSessionManagerWithEmbedded();

      await expect(
        manager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          embeddedAgentId: STUB_EMBEDDED_DEF.id,
          contextWindowTokens: 32000,
        }),
      ).rejects.toThrow(/contextWindowTokens/);

      // Not silently dropped and not silently succeeded -- no ghost session.
      expect(manager.getAllSessions()).toHaveLength(0);
      const persisted = await manager.getSessionRepository().findAll();
      expect(persisted).toHaveLength(0);
    });

    it('still succeeds when embeddedAgentId is set alone (no model/reasoningEffort/contextWindowTokens) -- regression guard', async () => {
      const manager = await getSessionManagerWithEmbedded();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        embeddedAgentId: STUB_EMBEDDED_DEF.id,
      });

      const embeddedWorker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(embeddedWorker).toBeDefined();
    });
  });

  describe('createSession agentId (terminal) + contextWindowTokens (Issue #1554 -- kind-level reject, mirrors the embeddedAgentId block above)', () => {
    // contextWindowTokens is not a terminal-agent concept (agent-surface.md
    // Ruling 4: embedded-only). session-manager.ts's initialWorkerParams
    // ternary forwards it (rather than dropping it) on the 'agent' arm too,
    // purely so WorkerLifecycleManager.createWorker's kind-level check --
    // already pinned directly in worker-lifecycle-manager.test.ts's
    // "createWorker: embedded-agent model/reasoningEffort/contextWindowTokens
    // validation" describe block -- can reject it loudly instead of it
    // silently vanishing. This test proves that forwarding actually happens
    // through createSession's own layer, not just at createWorker directly.
    it('rejects contextWindowTokens on a terminal-agent selection, all the way up through createSession (agent-surface.md Ruling 4, kind-level)', async () => {
      const manager = await getSessionManager();

      await expect(
        manager.createSession({
          type: 'quick',
          locationPath: '/test/path',
          agentId: CLAUDE_CODE_AGENT_ID,
          contextWindowTokens: 32000,
        }),
      ).rejects.toThrow(/contextWindowTokens/);

      // Not silently dropped and not silently succeeded -- no ghost session.
      expect(manager.getAllSessions()).toHaveLength(0);
      const persisted = await manager.getSessionRepository().findAll();
      expect(persisted).toHaveLength(0);
    });
  });

  describe('createWorker', () => {
    it('should create a terminal worker in existing session', async () => {
      const manager = await getSessionManager();

      const sessionRequest: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(sessionRequest);

      const workerRequest: CreateWorkerParams = {
        type: 'terminal',
        name: 'Shell',
      };

      const worker = await manager.createWorker(session.id, workerRequest);

      expect(worker).not.toBeNull();
      expect(worker?.type).toBe('terminal');
      expect(worker?.name).toBe('Shell');
    });

    it('should return null for non-existent session', async () => {
      const manager = await getSessionManager();

      const workerRequest: CreateWorkerParams = {
        type: 'terminal',
        name: 'Shell',
      };

      const worker = await manager.createWorker('non-existent', workerRequest);
      expect(worker).toBeNull();
    });

    it('rejects an embedded-agent worker when no embeddedAgentManager is wired (null-object default)', async () => {
      // getSessionManager() omits embeddedAgentManager, so SessionManager uses
      // the null-object default whose getEmbeddedAgent resolves nothing. Any
      // embeddedAgentId is therefore treated as dangling and rejected — the
      // default must reject cleanly, not crash.
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await expect(
        manager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: 'anything',
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        manager.createWorker(session.id, {
          type: 'embedded-agent',
          embeddedAgentId: 'anything',
        }),
      ).rejects.toThrow('Embedded agent definition not found');
    });

    it('creates an embedded-agent worker named from the definition when the manager resolves it', async () => {
      // A SessionManager wired WITH an embeddedAgentManager stub that resolves
      // the id to a named definition. createWorker must succeed and name the
      // worker from the definition.
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) =>
            id === 'stub-def'
              ? {
                  id: 'stub-def',
                  name: 'Stub Model',
                  engine: 'openai-api',
                  isBuiltIn: false,
                  provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
                  createdBy: 'test-user-id',
                  createdAt: '2024-01-01T00:00:00.000Z',
                  updatedAt: '2024-01-01T00:00:00.000Z',
                }
              : undefined,
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });

      expect(worker).not.toBeNull();
      expect(worker?.type).toBe('embedded-agent');
      expect(worker?.name).toBe('Stub Model');
    });

    it("carries the definition's contextWindowTokens onto the created worker's public shape (#1556)", async () => {
      // Confirms the getEmbeddedAgentFn wiring threaded from SessionManager
      // into WorkerManager (constructor) reaches toPublicWorker's
      // embedded-agent case end-to-end -- not merely that the resolver
      // function itself works in isolation.
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) =>
            id === 'stub-def-cw'
              ? {
                  id: 'stub-def-cw',
                  name: 'Stub Model With Window',
                  engine: 'openai-api',
                  isBuiltIn: false,
                  provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
                  createdBy: 'test-user-id',
                  createdAt: '2024-01-01T00:00:00.000Z',
                  updatedAt: '2024-01-01T00:00:00.000Z',
                  contextWindowTokens: 64_000,
                }
              : undefined,
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def-cw',
      });

      expect(worker?.type).toBe('embedded-agent');
      if (worker?.type === 'embedded-agent') {
        expect(worker.contextWindowTokens).toBe(64_000);
      }
    });
  });

  describe('embedded-agent worker facade', () => {
    // Exercises the SessionManager facade methods that delegate to
    // EmbeddedAgentWorkerService (activate / sendUserMessage / cancel /
    // deactivate). These assertions fail if the facade delegation is removed
    // or mis-wired.
    const STUB_DEF = {
      id: 'stub-def',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    async function createManagerWithEmbedded(defs: Map<string, typeof STUB_DEF>) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => defs.get(id) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
    }

    async function createEmbeddedWorker(
      manager: Awaited<ReturnType<typeof createManagerWithEmbedded>>,
    ): Promise<{ sessionId: string; workerId: string }> {
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();
      return { sessionId: session.id, workerId: worker!.id };
    }

    it('sendEmbeddedAgentUserMessage surfaces a failed wake rather than dropping the message', async () => {
      // Idle eviction made delivery responsible for waking a worker with no
      // live subprocess, so "never activated" is no longer a terminal answer.
      // This worker's session has no owner, so the wake cannot mint an MCP
      // identity -- and the failure must reach the caller, not be swallowed.
      const manager = await createManagerWithEmbedded(new Map([['stub-def', STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      const res = await manager.sendEmbeddedAgentUserMessage(sessionId, workerId, 'hi');

      expect(res.ok).toBe(false);
      expect(res).toEqual({
        ok: false,
        code: 'NOT_ACTIVATED',
        error: expect.stringContaining('Cannot activate embedded-agent worker'),
      });
    });

    it('cancelEmbeddedAgentTurn returns false for a never-activated worker', async () => {
      const manager = await createManagerWithEmbedded(new Map([['stub-def', STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      expect(manager.cancelEmbeddedAgentTurn(sessionId, workerId)).toBe(false);
    });

    it('deactivateEmbeddedAgentWorker resolves as a no-op for a never-activated worker', async () => {
      const manager = await createManagerWithEmbedded(new Map([['stub-def', STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      await expect(manager.deactivateEmbeddedAgentWorker(sessionId, workerId)).resolves.toBeUndefined();
    });

    it('getEmbeddedAgentRestoreInfo returns null for a never-activated worker (facade delegation, Transcript Restore #1123 / #1205)', async () => {
      const manager = await createManagerWithEmbedded(new Map([['stub-def', STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      const info = manager.getEmbeddedAgentRestoreInfo(sessionId, workerId);
      expect(info).toBeNull();

      // Facade's return type annotation widened to include `completed: boolean`
      // (#1205) -- a compile-time guard so a future narrowing of this
      // annotation (dropping the field) fails typecheck here rather than only
      // surfacing downstream where a caller actually reads `.completed`.
      // The guard was inert from its introduction until the dynamic import was
      // typed (the module was `any`), so its reach is measured only since then.
      const _typeGuard:
        | { epoch: number; restoredMessageCount: number; repairedToolCallIds: string[]; completed: boolean }
        | { epoch: number; failed: true }
        | null = info;
      void _typeGuard;
    });

    it('getEmbeddedAgentSandboxResolution returns null for a never-activated worker (facade delegation)', async () => {
      const manager = await createManagerWithEmbedded(new Map([['stub-def', STUB_DEF]]));
      const { workerId } = await createEmbeddedWorker(manager);

      expect(manager.getEmbeddedAgentSandboxResolution(workerId)).toBeNull();
    });

    it('activateEmbeddedAgentWorker rejects when the definition was deleted after creation', async () => {
      const defs = new Map([['stub-def', STUB_DEF]]);
      const manager = await createManagerWithEmbedded(defs);
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      // Simulate the definition being deleted between creation and activation.
      defs.delete('stub-def');

      await expect(manager.activateEmbeddedAgentWorker(sessionId, workerId)).rejects.toThrow('stub-def');
    });

    it('threads the spawnAsUserFn option through to EmbeddedAgentWorkerService.activate (DI seam)', async () => {
      // Proves SessionManagerOptions.spawnAsUserFn is actually wired into the
      // constructed EmbeddedAgentWorkerService rather than silently falling
      // back to the real spawnAsUser (which would spawn a real `bun` process).
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };

      // Exitable fake streams/exited-promise (mirrors makeFakeSpawn in
      // embedded-agent-worker-service.test.ts): lets this test deactivate the
      // worker afterward instead of leaving background stdout/stderr readers
      // and the exit-observer's `subprocess.exited` await pending forever.
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };

      const subprocess: FakeSubprocess = {
        pid: 4242,
        exited,
        stdin,
        stdout,
        stderr,
        kill: () => {},
      };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);

      // Teardown: deactivate rather than leaving the fake subprocess "running"
      // past the test. deactivate() writes `shutdown` to stdin then races
      // `subprocess.exited` against a grace timeout -- simulating the exit
      // immediately after issuing deactivate resolves that race via the real
      // exit path (not the multi-second timeout), matching the
      // `EmbeddedAgentWorkerService.deactivate escalation` test pattern.
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      simulateExit(0);
      await deactivatePromise;
    });

    it('forwards a worker\'s window reading to the embeddedAgentManager register (window-drift feed wiring)', async () => {
      // Mutation measured: replacing the `recordWindowObservation` dep in
      // the EmbeddedAgentWorkerService construction in session-manager.ts
      // with a no-op fails this test (this test only; the spy is never
      // called) -- the manager's register would be left unfed.
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      const subprocess: FakeSubprocess = { pid: 4245, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));
      const recordWindowObservation = mock((_definitionId: string, _observation: unknown) => {});

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined),
          recordWindowObservation: recordWindowObservation as never,
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      stdoutCtrl.enqueue(
        new TextEncoder().encode(
          '{"v":1,"type":"context-compacted","source":"auto","providerStatedWindowTokens":65536}\n',
        ),
      );
      const deadline = Date.now() + 2000;
      while (recordWindowObservation.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(recordWindowObservation).toHaveBeenCalledWith('stub-def', { kind: 'providerStated', tokens: 65536 });

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      resolveExited(0);
      stdoutCtrl.close();
      stderrCtrl.close();
      await deactivatePromise;
    });

    it('forwards the ensureMemoryDirFn option through to EmbeddedAgentWorkerService (test/polarity seam, Issue #1709 PR-3b)', async () => {
      // Mutation measured: dropping `ensureMemoryDirFn: options.ensureMemoryDirFn`
      // from the EmbeddedAgentWorkerService construction in
      // session-manager.ts fails this test -- the override never reaches
      // the service, its default `prepareMemoryDir` runs instead, and
      // `context.memoryDir` is present in the captured init frame.
      const stdinWrites: string[] = [];
      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      const stdout = new ReadableStream<Uint8Array>({ start() {} });
      const stderr = new ReadableStream<Uint8Array>({ start() {} });
      const exited = new Promise<number>(() => {
        // Never resolves -- this test never deactivates the worker.
      });
      const subprocess: FakeSubprocess = { pid: 4244, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
        ensureMemoryDirFn: async () => undefined,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      expect(stdinWrites.length).toBeGreaterThanOrEqual(1);
      const initCommand = JSON.parse(stdinWrites[0]) as { type: string; context: Record<string, unknown> };
      expect(initCommand.type).toBe('init');
      expect('memoryDir' in initCommand.context).toBe(false);
    });

    it('forwards the resolveSandboxConfigFn option through to EmbeddedAgentWorkerService (test seam, Layer 2 PR D2, #2359)', async () => {
      // Mutation measured: dropping `resolveSandboxConfigFn: options.resolveSandboxConfigFn`
      // from the EmbeddedAgentWorkerService construction in
      // session-manager.ts fails this test -- the override never reaches
      // the service, its default resolver runs instead, and the captured
      // init frame's `sandboxConfig` would not equal the overridden value.
      const SDK_STUB_DEF = {
        id: 'stub-def-sandbox',
        name: 'Stub Claude SDK',
        engine: 'claude-sdk' as const,
        isBuiltIn: false,
        provider: { model: 'claude-sonnet-5' },
        createdBy: 'test-user-id',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      const resolvedConfig = {
        enabled: true,
        filesystem: { denyRead: ['/secret'], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: [], allow: [], ask: [] },
      };
      const stdinWrites: string[] = [];
      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      const stdout = new ReadableStream<Uint8Array>({ start() {} });
      const stderr = new ReadableStream<Uint8Array>({ start() {} });
      const exited = new Promise<number>(() => {
        // Never resolves -- this test never deactivates the worker.
      });
      const subprocess: FakeSubprocess = { pid: 4245, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def-sandbox' ? SDK_STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
        resolveSandboxConfigFn: async () => resolvedConfig,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def-sandbox',
      });
      expect(worker).not.toBeNull();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      expect(stdinWrites.length).toBeGreaterThanOrEqual(1);
      const initCommand = JSON.parse(stdinWrites[0]) as { type: string; sandboxConfig: unknown };
      expect(initCommand.type).toBe('init');
      expect(initCommand.sandboxConfig).toEqual(resolvedConfig);
    });

    it('auto-activates a revived embedded-agent worker with an undelivered initial-prompt obligation on resumeSession (Issue #1264)', async () => {
      // Proves SessionManager's real wiring (activateEmbeddedAgentWorker dep
      // passed to SessionPauseResumeService, session-manager.ts) actually
      // reaches EmbeddedAgentWorkerService.activate end-to-end via
      // SessionPauseResumeService's revival hook -- the exhaustive
      // eligibility-boundary coverage lives in
      // session-pause-resume-service.test.ts against mocked deps; this test
      // is the DI-seam proof that the real wiring is not mis-plumbed,
      // mirroring the "threads spawnAsUserFn option through" test above.
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 5555, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      // Create a worktree session whose initial worker is embedded-agent,
      // with a non-empty initialPrompt, and never activate it -- matching
      // the "server died before the worker's first activation" scenario
      // Issue #1264 fixes.
      const session = await manager.createSession(
        {
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          embeddedAgentId: 'stub-def',
          initialPrompt: 'Summarize this repo (Issue #1264 wiring test)',
        },
        { createdBy: 'test-user-id' },
      );
      const embeddedWorker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(embeddedWorker).toBeDefined();
      expect(fakeSpawnAsUserFn).not.toHaveBeenCalled();

      await manager.pauseSession(session.id, 'user');
      expect(manager.getSession(session.id)).toBeUndefined();

      await manager.resumeSession(session.id);

      expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);

      // Teardown: deactivate the now-live subprocess.
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, embeddedWorker!.id);
      simulateExit(0);
      await deactivatePromise;
    });

    it('sendEmbeddedAgentUserMessage threads clientMessageId through to the persisted/broadcast event (facade pass-through)', async () => {
      // Issue #1117: SessionManager.sendEmbeddedAgentUserMessage is a
      // one-line pass-through to EmbeddedAgentWorkerService.sendUserMessage.
      // There is no injectable test double for that internal service, so
      // this test proves the pass-through via the public interface: read
      // the persisted transcript back through getWorkerOutputHistory (the
      // same read path the client uses on reconnect) and confirm the
      // clientMessageId argument survived the facade call unchanged.
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 4444, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      const res = await manager.sendEmbeddedAgentUserMessage(session.id, worker!.id, 'hi', 'client-msg-99');
      expect(res).toEqual({ ok: true, id: expect.any(String) });

      const history = await manager.getWorkerOutputHistory(session.id, worker!.id, 0);
      expect(history).not.toBeNull();
      const userMessageLine = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; clientMessageId?: string })
        .find((event: { type: string; clientMessageId?: string }) => event.type === 'user-message');
      expect(userMessageLine?.clientMessageId).toBe('client-msg-99');

      // Teardown (mirrors the sibling tests in this describe block).
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      simulateExit(0);
      await deactivatePromise;
    });

    it('sendEmbeddedAgentSystemNotification threads params/opts through to the persisted notification marker (facade pass-through, Issue #1351)', async () => {
      // SessionManager.sendEmbeddedAgentSystemNotification is a one-line
      // pass-through to EmbeddedAgentWorkerService.sendSystemNotification.
      // There is no injectable test double for that internal service, so
      // this test proves the pass-through via the public interface: read
      // the persisted transcript back through getWorkerOutputHistory (the
      // same read path the client uses on reconnect) and confirm the
      // structured params/opts survived the facade call unchanged.
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 4445, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      const res = await manager.sendEmbeddedAgentSystemNotification(
        session.id,
        worker!.id,
        {
          kind: 'internal-message',
          tag: 'internal:message',
          fields: { source: 'session', from: 'sender-id', summary: 'Message from session Sender', path: '/x/m1.json' },
          intent: 'triage',
        },
        { replyToSessionId: 'sender-id' },
      );
      expect(res).toEqual({ ok: true, id: expect.any(String) });

      const history = await manager.getWorkerOutputHistory(session.id, worker!.id, 0);
      expect(history).not.toBeNull();
      const userMessageLine = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; text?: string; notification?: { kind: string; summary?: string } })
        .find((event) => event.type === 'user-message');
      expect(userMessageLine?.notification).toEqual({ kind: 'internal-message', summary: 'Message from session Sender' });
      expect(userMessageLine?.text).toContain('[internal:message]');
      expect(userMessageLine?.text).toContain('[Reply Instructions]');

      // Teardown (mirrors the sibling tests in this describe block).
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      simulateExit(0);
      await deactivatePromise;
    });
  });

  describe('setEmbeddedAgentParameters (agent-surface.md Phase 3, mid-run model / effort / window)', () => {
    const PARAM_DEF = {
      id: 'param-def',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      contextWindowTokens: 128_000,
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    /**
     * Mints a FRESH fake subprocess per spawn (unlike the single-subprocess
     * fakes elsewhere in this file), because the restart pins below activate
     * twice, and auto-resolves `exited` the moment `shutdown` is written so a
     * deactivate resolves through the real exit path rather than the
     * multi-second grace timeout.
     */
    function makeMultiSpawn() {
      const stdinWrites: string[] = [];
      const spawnCount = { value: 0 };
      const events: string[] = [];
      const fn: SpawnAsUserFn = () => {
        spawnCount.value += 1;
        let resolveExited!: (code: number) => void;
        const exited = new Promise<number>((resolve) => {
          resolveExited = resolve;
        });
        let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
        let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
        const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
        let exitedAlready = false;
        const finish = () => {
          if (exitedAlready) return;
          exitedAlready = true;
          resolveExited(0);
          stdoutCtrl.close();
          stderrCtrl.close();
        };
        const stdin: FakeFileSink = {
          write: (chunk: string | Uint8Array) => {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            stdinWrites.push(text);
            events.push(`stdin:${(JSON.parse(text) as { type: string }).type}`);
            if (text.includes('"shutdown"')) finish();
            return 0;
          },
          end: () => 0,
          flush: () => 0,
        };
        const subprocess: FakeSubprocess = { pid: 4242 + spawnCount.value, exited, stdin, stdout, stderr, kill: () => finish() };
        return toSpawnAsUserResult({ subprocess, stdin });
      };
      return { fn, stdinWrites, spawnCount, events };
    }

    async function setupActivated(defs?: Map<string, typeof PARAM_DEF>) {
      const definitions = defs ?? new Map([[PARAM_DEF.id, { ...PARAM_DEF }]]);
      const spawn = makeMultiSpawn();
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager: SessionManager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => definitions.get(id) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: spawn.fn,
      });
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: PARAM_DEF.id,
      });
      return { manager, spawn, definitions, sessionId: session.id, workerId: worker!.id };
    }

    /** The persisted row for one worker, read back through the repository. */
    async function readPersistedWorker(manager: SessionManager, sessionId: string, workerId: string) {
      const persisted = await manager.getSessionRepository().findById(sessionId);
      return persisted!.workers.find((w) => w.id === workerId) as PersistedWorker & {
        model: string | null;
        reasoningEffort: string | null;
        contextWindowTokens: number | null;
      };
    }

    function readPublicWorker(manager: SessionManager, sessionId: string, workerId: string) {
      const worker = manager.getSession(sessionId)!.workers.find((w) => w.id === workerId)!;
      if (worker.type !== 'embedded-agent') throw new Error('expected an embedded-agent worker');
      return worker;
    }

    it('persists BEFORE forwarding to the subprocess (call-order pin, not merely "both happened")', async () => {
      const { manager, spawn, sessionId, workerId } = await setupActivated();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);

      // Record the two events in call order. A crash between them must never
      // leave a subprocess running values that were never written down, so
      // the ORDER is the contract, not the pair.
      const order: string[] = [];
      const repository = manager.getSessionRepository();
      const realSave = repository.save.bind(repository);
      spyOn(repository, 'save').mockImplementation(async (session) => {
        order.push('persist');
        await realSave(session);
      });
      const before = spawn.stdinWrites.length;

      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });

      order.push(...spawn.stdinWrites
        .slice(before)
        .map((line) => `forward:${(JSON.parse(line) as { type: string }).type}`));
      expect(order).toEqual(['persist', 'forward:set-model-params']);
    });

    it('forwards the RESOLVED EFFECTIVE triple, which differs from the patch when the patch clears the model', async () => {
      // The sharpest form: the patch says `model: null` and the forwarded
      // command says `qwen3:32b` -- a value that appears nowhere in the patch,
      // and could only come from resolving against the definition.
      const { manager, spawn, sessionId, workerId } = await setupActivated();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });
      const before = spawn.stdinWrites.length;

      await manager.setEmbeddedAgentParameters(sessionId, workerId, { model: null });

      expect(JSON.parse(spawn.stdinWrites[before])).toEqual({
        v: 1,
        type: 'set-model-params',
        model: 'qwen3:32b',
        reasoningEffort: null,
        // Cleared with the model, and the definition's own 128_000 is NOT
        // what is forwarded either -- once the model override is gone the
        // definition's window applies again, which is exactly 128_000 here.
        contextWindowTokens: 128_000,
      });
    });

    it('forwards a partial patch as the whole triple, filling the untouched fields from current state', async () => {
      const { manager, spawn, sessionId, workerId } = await setupActivated();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });
      const before = spawn.stdinWrites.length;

      // Only the effort changes; model and window must still be sent.
      await manager.setEmbeddedAgentParameters(sessionId, workerId, { reasoningEffort: 'high' });

      expect(JSON.parse(spawn.stdinWrites[before])).toEqual({
        v: 1,
        type: 'set-model-params',
        model: 'qwen3:72b',
        reasoningEffort: 'high',
        contextWindowTokens: 32_000,
      });
    });

    it('broadcasts the session update and returns the updated public worker', async () => {
      const { manager, sessionId, workerId } = await setupActivated();
      const updates: Session[] = [];
      manager.setSessionLifecycleCallbacks({ onSessionUpdated: (session) => { updates.push(session); } });

      const returned = await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        reasoningEffort: 'high',
      });

      expect(returned?.type).toBe('embedded-agent');
      if (returned?.type === 'embedded-agent') {
        expect(returned.reasoningEffort).toBe('high');
        expect(returned.hasParameterOverride).toBe(true);
      }
      const broadcastWorker = updates.at(-1)!.workers.find((w) => w.id === workerId)!;
      expect(broadcastWorker.type).toBe('embedded-agent');
      if (broadcastWorker.type === 'embedded-agent') {
        expect(broadcastWorker.reasoningEffort).toBe('high');
      }
    });

    it('succeeds with no live subprocess (the ordinary pre-activation case) -- the durable write is what matters', async () => {
      const { manager, spawn, sessionId, workerId } = await setupActivated();
      expect(spawn.spawnCount.value).toBe(0);

      const returned = await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        reasoningEffort: 'high',
      });

      expect(returned).not.toBeNull();
      expect((await readPersistedWorker(manager, sessionId, workerId)).reasoningEffort).toBe('high');
    });

    it('returns null for a missing session, a missing worker, and a worker of the wrong type', async () => {
      const { manager, sessionId } = await setupActivated();
      const terminal = await manager.createWorker(sessionId, { type: 'terminal' });

      expect(await manager.setEmbeddedAgentParameters('no-such-session', 'w', { reasoningEffort: 'high' })).toBeNull();
      expect(await manager.setEmbeddedAgentParameters(sessionId, 'no-such-worker', { reasoningEffort: 'high' })).toBeNull();
      expect(await manager.setEmbeddedAgentParameters(sessionId, terminal!.id, { reasoningEffort: 'high' })).toBeNull();
    });

    it('propagates a ValidationError from the shared validator (a 400 at the route)', async () => {
      const { manager, sessionId, workerId } = await setupActivated();

      await expect(
        manager.setEmbeddedAgentParameters(sessionId, workerId, { contextWindowTokens: 32_000 }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('persists the NORMALISED value, not the caller\'s padded one', async () => {
      const { manager, sessionId, workerId } = await setupActivated();

      await manager.setEmbeddedAgentParameters(sessionId, workerId, { reasoningEffort: '  high  ' });

      expect((await readPersistedWorker(manager, sessionId, workerId)).reasoningEffort).toBe('high');
    });

    // ---- Ruling 3 / Ruling 4 consequences ----

    it('model: null restores LIVE-READ of the definition -- a definition edit after the clear is visible again', async () => {
      // Not merely "the field is null": the point of clearing is that the
      // worker starts tracking the definition again, which only a later
      // definition EDIT can demonstrate.
      const definitions = new Map([[PARAM_DEF.id, { ...PARAM_DEF }]]);
      const { manager, sessionId, workerId } = await setupActivated(definitions);

      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });
      expect(readPublicWorker(manager, sessionId, workerId).model).toBe('qwen3:72b');

      await manager.setEmbeddedAgentParameters(sessionId, workerId, { model: null });
      definitions.set(PARAM_DEF.id, {
        ...PARAM_DEF,
        provider: { ...PARAM_DEF.provider, model: 'qwen3:110b' },
      });

      expect(readPublicWorker(manager, sessionId, workerId).model).toBe('qwen3:110b');
    });

    it('clearing the model clears the window with it, by construction (Ruling 4, server-side half)', async () => {
      const { manager, sessionId, workerId } = await setupActivated();
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });

      await manager.setEmbeddedAgentParameters(sessionId, workerId, { model: null });

      const row = await readPersistedWorker(manager, sessionId, workerId);
      expect(row.model).toBeNull();
      expect(row.contextWindowTokens).toBeNull();
    });

    it('contextWindowTokens: null alongside a model makes the EFFECTIVE window indeterminate, not the definition\'s', async () => {
      const { manager, sessionId, workerId } = await setupActivated();

      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: null,
      });

      // The definition declares 128_000; a worker running a DIFFERENT model
      // must not inherit it.
      expect(readPublicWorker(manager, sessionId, workerId).contextWindowTokens).toBeUndefined();
    });

    it('the override survives deactivate -> activate, and the NEW init command reads it from the persisted row', async () => {
      const { manager, spawn, sessionId, workerId } = await setupActivated();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        reasoningEffort: 'high',
        contextWindowTokens: 32_000,
      });

      await manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      const before = spawn.stdinWrites.length;
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);

      const row = await readPersistedWorker(manager, sessionId, workerId);
      expect(row.model).toBe('qwen3:72b');
      expect(row.reasoningEffort).toBe('high');
      expect(row.contextWindowTokens).toBe(32_000);

      const init = JSON.parse(spawn.stdinWrites[before]);
      expect(init.type).toBe('init');
      expect(init.provider.model).toBe('qwen3:72b');
      expect(init.provider.reasoningEffort).toBe('high');
      expect(init.compaction.contextWindowTokens).toBe(32_000);
    });

    it('the override survives restartAllAgentWorkers (the same read-back, through the bulk path)', async () => {
      const { manager, sessionId, workerId } = await setupActivated();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        contextWindowTokens: 32_000,
      });

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.results.find((r) => r.workerId === workerId)?.outcome).toBe('restarted');
      const row = await readPersistedWorker(manager, sessionId, workerId);
      expect(row.model).toBe('qwen3:72b');
      expect(row.contextWindowTokens).toBe(32_000);
    });

    it('clearing an override mid-run and a fresh worker that never had one reach the SAME persisted state', async () => {
      // The twin of "the override survives a restart": clearing must land on
      // exactly the state a never-overridden worker is in, not on a
      // near-miss (e.g. an empty string, or a window left behind). Compared
      // as whole rows so a field added later is covered without editing this
      // test.
      const { manager, sessionId, workerId } = await setupActivated();
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: 'qwen3:72b',
        reasoningEffort: 'high',
        contextWindowTokens: 32_000,
      });
      await manager.setEmbeddedAgentParameters(sessionId, workerId, {
        model: null,
        reasoningEffort: null,
      });

      const fresh = await manager.createWorker(sessionId, {
        type: 'embedded-agent',
        embeddedAgentId: PARAM_DEF.id,
      });

      const cleared = await readPersistedWorker(manager, sessionId, workerId);
      const never = await readPersistedWorker(manager, sessionId, fresh!.id);
      expect({
        model: cleared.model,
        reasoningEffort: cleared.reasoningEffort,
        contextWindowTokens: cleared.contextWindowTokens,
      }).toEqual({
        model: never.model,
        reasoningEffort: never.reasoningEffort,
        contextWindowTokens: never.contextWindowTokens,
      });
      expect(readPublicWorker(manager, sessionId, workerId).hasParameterOverride).toBe(
        readPublicWorker(manager, sessionId, fresh!.id).hasParameterOverride,
      );
    });
  });

  describe('setMcpServerPermissions (epic #1636 Phase 5 PR-2)', () => {
    const SDK_DEF = {
      id: 'sdk-def',
      name: 'Claude',
      engine: 'claude-sdk' as const,
      isBuiltIn: true,
      provider: { model: 'claude-sonnet-5' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    /** Fake spawn with controllable stdout, for pushing a discovered event through the real activation path. */
    function makeControllableSpawn() {
      const stdinWrites: string[] = [];
      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      const subprocess: FakeSubprocess = { pid: 4242, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));
      return {
        fakeSpawnAsUserFn,
        stdinWrites,
        // Test seam: mutable so a test can force `stdin.write` to throw
        // (mirrors `embedded-agent-worker-service.test.ts`'s
        // `h.worker.stdin!.write = () => { throw ... }` pattern) and
        // observe a live-subprocess write failure through the REAL
        // SessionManager -> EmbeddedAgentWorkerService chain.
        stdin,
        pushStdout: (s: string) => stdoutCtrl.enqueue(new TextEncoder().encode(s)),
        simulateExit: (code: number) => {
          resolveExited(code);
          stdoutCtrl.close();
          stderrCtrl.close();
        },
      };
    }

    async function waitForCondition(cond: () => boolean, timeoutMs = 1000): Promise<void> {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out');
        await new Promise((r) => setTimeout(r, 2));
      }
    }

    // `setupSdkWorker` builds a QUICK session (`locationPath: '/test/path'`),
    // so every `setMcpServerPermissions` call below resolves to a PATH scope
    // (Issue #1786) -- `/test/path` does not exist in this suite's memfs, so
    // `resolveMcpPermissionScope` falls back to `path.resolve`, a no-op on
    // an already-absolute path.
    const QUICK_SCOPE = { kind: 'path' as const, locationPath: '/test/path' };

    async function setupSdkWorker() {
      const spawn = makeControllableSpawn();
      const upsert = mock(async (params: { scope: McpPermissionScope; serverName: string; configHash: string; decision: 'allow' | 'deny'; decidedBy: string }) => ({
        id: `perm-${params.serverName}`,
        ...params,
        createdAt: '2026-01-01T00:00:00.000Z',
        decidedAt: '2026-01-01T00:00:00.000Z',
      }));
      const listByScope = mock(async (): Promise<McpServerPermissionRow[]> => []);
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager: SessionManager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === SDK_DEF.id ? SDK_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: spawn.fakeSpawnAsUserFn,
        mcpServerPermissionRepository: { listByScope: listByScope as never, upsert: upsert as never },
      });
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: SDK_DEF.id,
      });
      return { manager, spawn, upsert, listByScope, sessionId: session.id, workerId: worker!.id };
    }

    it('returns null for a nonexistent session, a nonexistent worker, or the wrong worker type', async () => {
      const { manager, sessionId, workerId } = await setupSdkWorker();
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/terminal', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const terminal = session.workers.find((w) => w.type !== 'embedded-agent');

      expect(await manager.setMcpServerPermissions('no-such-session', workerId, [], 'user-1')).toBeNull();
      expect(await manager.setMcpServerPermissions(sessionId, 'no-such-worker', [], 'user-1')).toBeNull();
      if (terminal) {
        expect(await manager.setMcpServerPermissions(session.id, terminal.id, [], 'user-1')).toBeNull();
      }
    });

    it('records the decision durably even for a worker with no discovery reading yet (dormant/never-activated)', async () => {
      const { manager, upsert, sessionId, workerId } = await setupSdkWorker();

      const result = await manager.setMcpServerPermissions(
        sessionId,
        workerId,
        [{ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }],
        'user-1',
      );

      expect(result).not.toBeNull();
      expect(upsert).toHaveBeenCalledWith({
        scope: QUICK_SCOPE,
        serverName: 'chrome-devtools',
        configHash: 'hash-1',
        decision: 'allow',
        decidedBy: 'user-1',
      });
      // Nothing to reflect: no discovery reading exists yet.
      if (result!.type === 'embedded-agent') {
        expect(result!.mcpServers).toBeUndefined();
      }
    });

    it('reflects the decision on a DORMANT worker (activated once, then deactivated) with no live command sent', async () => {
      const { manager, spawn, upsert, sessionId, workerId } = await setupSdkWorker();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      spawn.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending' }],
        })}\n`,
      );
      await waitForCondition(() => {
        const w = manager.getSession(sessionId)!.workers.find((x) => x.id === workerId)!;
        return w.type === 'embedded-agent' && w.mcpServers !== undefined;
      });

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      spawn.simulateExit(0);
      await deactivatePromise;

      const result = await manager.setMcpServerPermissions(
        sessionId,
        workerId,
        [{ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }],
        'user-1',
      );

      expect(upsert).toHaveBeenCalledTimes(1);
      const worker = result!;
      expect(worker.type === 'embedded-agent' && worker.mcpServers).toEqual([
        { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'allowed' },
      ]);
      // The worker is DORMANT (deactivated above) -- there is no live
      // subprocess to tell, so `applyMcpServerPermissions` returns
      // `{ ok: true, live: false }` and no additional stdin write happens as
      // a side effect of recording the decision. No new spawn either: a
      // dormant worker's decision applies at its NEXT activation, not by
      // respawning here.
      expect(spawn.fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);
    });

    it('CodeRabbit finding, PR #1794: a LIVE worker whose stdin write throws still durably records the decision and responds successfully, but never as if the live session was updated', async () => {
      const { manager, spawn, upsert, sessionId, workerId } = await setupSdkWorker();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      spawn.pushStdout(
        `${JSON.stringify({
          v: 1,
          type: 'mcp-servers-discovered',
          servers: [{ name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'pending', status: 'connected' }],
        })}\n`,
      );
      await waitForCondition(() => {
        const w = manager.getSession(sessionId)!.workers.find((x) => x.id === workerId)!;
        return w.type === 'embedded-agent' && w.mcpServers !== undefined;
      });

      // Force the live subprocess's stdin write to throw -- the write-failed
      // case the (dormant-worker-only) test above cannot exercise, since the
      // worker here is genuinely LIVE (never deactivated).
      spawn.stdin.write = () => {
        throw new Error('EPIPE');
      };

      const result = await manager.setMcpServerPermissions(
        sessionId,
        workerId,
        [{ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }],
        'user-1',
      );

      // The durable write happened regardless of the live-apply outcome --
      // this is the SAME fact a dormant worker's call establishes, and the
      // whole point of the fix is that a live-apply failure does not
      // suppress it.
      expect(upsert).toHaveBeenCalledTimes(1);
      // The response still succeeds -- HTTP 200-equivalent at this layer --
      // and the decision field reflects the just-recorded row. `status`
      // stays exactly what the last REAL discovered event reported
      // ('connected') -- the synthetic delivery-failed event appended by
      // `applyMcpServerPermissions` is NOT a discovery and must never
      // overwrite `worker.mcpServers`, i.e. must never claim the live
      // session was updated.
      const worker = result!;
      expect(worker.type === 'embedded-agent' && worker.mcpServers).toEqual([
        { name: 'chrome-devtools', scope: 'project', hash: 'hash-1', decision: 'allowed', status: 'connected' },
      ]);
    });

    it('live-apply: sends a set-mcp-servers command carrying the FULL currently-allowed set to a LIVE worker', async () => {
      const { manager, spawn, listByScope, sessionId, workerId } = await setupSdkWorker();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      // The composition reads the scope's CURRENT allow rows (not just
      // the pair just recorded) -- seed a pre-existing allow row for a
      // DIFFERENT server so the live command's content proves that.
      listByScope.mockImplementation(async () => [
        {
          id: 'perm-existing',
          scope: QUICK_SCOPE,
          serverName: 'chrome-devtools',
          configHash: 'hash-1',
          decision: 'allow' as const,
          decidedBy: 'user-0',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'perm-new',
          scope: QUICK_SCOPE,
          serverName: 'other-server',
          configHash: 'hash-2',
          decision: 'allow' as const,
          decidedBy: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          decidedAt: '2026-01-01T00:00:00.000Z',
        },
      ]);
      const before = spawn.stdinWrites.length;

      await manager.setMcpServerPermissions(
        sessionId,
        workerId,
        [{ name: 'other-server', hash: 'hash-2', decision: 'allow' }],
        'user-1',
      );

      expect(JSON.parse(spawn.stdinWrites[before])).toEqual({
        v: 1,
        type: 'set-mcp-servers',
        allowedProjectMcpServers: [
          { name: 'chrome-devtools', hash: 'hash-1' },
          { name: 'other-server', hash: 'hash-2' },
        ],
      });
    });

    it('persists BEFORE forwarding to a live subprocess (call-order pin, not merely "both happened")', async () => {
      const { manager, spawn, sessionId, workerId } = await setupSdkWorker();
      await manager.activateEmbeddedAgentWorker(sessionId, workerId);

      const order: string[] = [];
      const repository = manager.getSessionRepository();
      const realSave = repository.save.bind(repository);
      spyOn(repository, 'save').mockImplementation(async (session) => {
        order.push('persist');
        await realSave(session);
      });
      const before = spawn.stdinWrites.length;

      await manager.setMcpServerPermissions(
        sessionId,
        workerId,
        [{ name: 'chrome-devtools', hash: 'hash-1', decision: 'allow' }],
        'user-1',
      );

      order.push(
        ...spawn.stdinWrites.slice(before).map((line) => `forward:${(JSON.parse(line) as { type: string }).type}`),
      );
      expect(order).toEqual(['persist', 'forward:set-mcp-servers']);
    });
  });

  describe('SessionManager.deliverWorkerNotification (Issue #1574, R1 delivery seam)', () => {
    const TIMER_PARAMS: PtyNotificationParams = {
      kind: 'internal-timer',
      tag: 'internal:timer',
      fields: {
        timerId: 't1',
        action: 'check the build',
        fireCount: '1',
        nextIntervalSeconds: '60',
        nextFireAt: '2026-01-01T00:01:00.000Z',
      },
      intent: 'inform',
    };

    const STUB_DEF = {
      id: 'stub-def-1574',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    it('PTY-backed target: writes text BYTE-IDENTICAL to buildPtyNotificationText(params)', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Frozen clock: buildPtyNotificationText stamps `new Date().toISOString()`
      // internally both in production and in this test's own expectedText
      // computation -- without a frozen clock the two calls could straddle a
      // millisecond boundary on a loaded CI runner (same pattern as
      // pty-notification.test.ts / embedded-agent-worker-service.test.ts's
      // sendSystemNotification tests, Issue #1321).
      setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      let result: Awaited<ReturnType<typeof manager.deliverWorkerNotification>>;
      let expectedText: string;
      try {
        result = await manager.deliverWorkerNotification(session.id, agentWorker.id, TIMER_PARAMS);
        expectedText = buildPtyNotificationText(TIMER_PARAMS);
      } finally {
        setSystemTime();
      }

      expect(result).toEqual({ ok: true });
      expect(ptyFactory.instances[0].writtenData.join('')).toContain(expectedText);
    });

    it('embedded-agent target: routes through sendEmbeddedAgentSystemNotification with the SAME params (activates on delivery, R4)', async () => {
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 9001, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === STUB_DEF.id ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: STUB_DEF.id,
      });
      expect(worker).not.toBeNull();
      expect(fakeSpawnAsUserFn).not.toHaveBeenCalled();

      // Deactivated (dormant) -- deliverWorkerNotification's embedded branch
      // must activate on delivery (via sendSystemNotification ->
      // deliverUserTurn -> ensureDeliverable), matching R4.
      const result = await manager.deliverWorkerNotification(session.id, worker!.id, TIMER_PARAMS);
      expect(result).toEqual({ ok: true });
      expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);

      const history = await manager.getWorkerOutputHistory(session.id, worker!.id, 0);
      expect(history).not.toBeNull();
      const userMessageLine = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; text?: string; notification?: { kind: string } })
        .find((event) => event.type === 'user-message');
      expect(userMessageLine).toBeDefined();
      expect(userMessageLine!.notification).toEqual({ kind: 'internal-timer' });
      expect(userMessageLine!.text).toContain('[internal:timer]');

      // Teardown (mirrors the sibling tests in the facade describe block above).
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      simulateExit(0);
      await deactivatePromise;
    });

    it('git-diff target: resolves { ok: false } (cannot receive notifications)', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const gitDiffWorker = session.workers.find((w: Worker) => w.type === 'git-diff')!;
      expect(gitDiffWorker).toBeDefined();

      const result = await manager.deliverWorkerNotification(session.id, gitDiffWorker.id, TIMER_PARAMS);
      expect(result).toEqual({ ok: false, error: expect.any(String), reason: 'unsupported-worker' });
    });

    it('unresolved worker: resolves { ok: false }', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const result = await manager.deliverWorkerNotification(session.id, 'non-existent-worker', TIMER_PARAMS);
      expect(result).toEqual({ ok: false, error: expect.any(String), reason: 'not-found' });
    });

    // Q12 polarity (Issue #1654): on unmodified main, writePtyNotification's
    // `writeInput` callback is typed `(data: string) => void`, discarding
    // the boolean WorkerManager.writeInput returns, so the PTY branch
    // reports `{ ok: true }` unconditionally even when the write never
    // reached a live PTY. This test must fail against unmodified main.
    it('PTY-backed target whose pty is null (bypassing routing predicate): resolves { ok: false, error: /PTY write rejected/ }', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const internalWorker = manager.getWorker(session.id, agentWorker.id);
      if (!internalWorker || !isInternalPtyWorker(internalWorker)) {
        throw new Error('expected a PTY-backed internal worker');
      }
      internalWorker.pty = null;

      const result = await manager.deliverWorkerNotification(session.id, agentWorker.id, TIMER_PARAMS);

      expect(result).toEqual({
        ok: false,
        error: expect.stringMatching(/PTY write rejected/),
        reason: 'pty-inactive',
      });
    });

    it('PTY-backed target whose write throws: resolves { ok: false, reason: pty-write-failed }', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const writeSpy = spyOn(manager, 'writeWorkerInput').mockImplementation(() => {
        throw new Error('pty write blew up');
      });

      try {
        const result = await manager.deliverWorkerNotification(session.id, agentWorker.id, TIMER_PARAMS);
        expect(result).toEqual({ ok: false, error: 'pty write blew up', reason: 'pty-write-failed' });
      } finally {
        writeSpy.mockRestore();
      }
    });

    it('embedded-agent target whose delivery fails: resolves { ok: false, reason: embedded-delivery-failed }', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === STUB_DEF.id ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: STUB_DEF.id,
      });
      expect(worker).not.toBeNull();
      const sendSpy = spyOn(manager, 'sendEmbeddedAgentSystemNotification').mockResolvedValue({
        ok: false,
        code: 'WRITE_FAILED',
        error: 'stdin closed',
      });

      try {
        const result = await manager.deliverWorkerNotification(session.id, worker!.id, TIMER_PARAMS);
        expect(result).toEqual({ ok: false, error: 'stdin closed', reason: 'embedded-delivery-failed' });
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('PTY-backed target with a live pty: resolves { ok: true }', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const result = await manager.deliverWorkerNotification(session.id, agentWorker.id, TIMER_PARAMS);

      expect(result).toEqual({ ok: true });
    });
  });

  describe('MCP token registry sharing (Phase 4)', () => {
    // WorkerManager (terminal-agent PTY path) and EmbeddedAgentWorkerService
    // (embedded-agent path) are both constructed with the SAME
    // `options.mcpTokenRegistry` instance (session-manager.ts constructor).
    // A future refactor that accidentally constructs two separate
    // `new McpTokenRegistry()` instances -- one per consumer -- would make
    // each consumer reject the other's tokens with no error until it hit
    // production. This test proves the injected registry is the one live
    // instance both consumers observe, by (a) minting directly on it to
    // simulate the WorkerManager/terminal-agent path, (b) driving a real
    // EmbeddedAgentWorkerService.activate() and confirming its minted token
    // lands in the SAME instance, and (c) confirming revokeByWorker scopes
    // to a single worker rather than clearing the shared registry.
    const STUB_DEF = {
      id: 'stub-def',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    it('mints embedded-agent tokens into the same injected registry a terminal-agent-path token was minted into, and scopes revocation per worker', async () => {
      const sharedRegistry = new McpTokenRegistry();

      // Simulate a token minted by the terminal-agent (WorkerManager) PTY
      // activation path, which mints directly on `options.mcpTokenRegistry`
      // (see worker-manager.ts's `this.mcpTokenRegistry.mint(...)` call in
      // AUTH_MODE=multi-user). We mint directly here rather than driving a
      // real multi-user PTY activation to keep this test's concern isolated
      // to the shared-registry-instance wiring; WorkerManager's own
      // `lookupOsUserFn` / `runAsUserImpl` passthrough (now exposed on
      // `SessionManagerOptions` too) is covered by dedicated tests in
      // worker-manager.test.ts and the "lookupOsUserFn / runAsUserImpl
      // passthrough to WorkerManager" describe block below.
      const terminalWorkerToken = sharedRegistry.mint({
        sessionId: 'terminal-session',
        workerId: 'terminal-worker-fake',
        userId: 'test-user-id',
      });
      expect(sharedRegistry.verify(terminalWorkerToken)).not.toBeNull();

      // Capture stdin writes so we can recover the actual token
      // EmbeddedAgentWorkerService.activate() mints and delivers in its
      // init command, without duplicating its mint/JSON logic.
      const written: string[] = [];
      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          written.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 4343, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
        mcpTokenRegistry: sharedRegistry,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const worker = await manager.createWorker(session.id, {
        type: 'embedded-agent',
        embeddedAgentId: 'stub-def',
      });
      expect(worker).not.toBeNull();
      const embeddedWorkerId = worker!.id;

      await manager.activateEmbeddedAgentWorker(session.id, embeddedWorkerId);

      // Recover the token EmbeddedAgentWorkerService minted from the init
      // command it wrote to stdin.
      expect(written.length).toBe(1);
      const initCommand = JSON.parse(written[0]) as { mcp: { token: string } };
      const embeddedWorkerToken = initCommand.mcp.token;
      expect(embeddedWorkerToken).not.toBe(terminalWorkerToken);

      // The embedded-agent token verifies against `sharedRegistry` -- the
      // exact instance this test constructed and injected via
      // `options.mcpTokenRegistry`. Since this test holds no other
      // reference to whatever registry EmbeddedAgentWorkerService actually
      // used internally, a successful verify here proves it minted into
      // `sharedRegistry` and not a separate internally-constructed instance.
      const embeddedIdentity = sharedRegistry.verify(embeddedWorkerToken);
      expect(embeddedIdentity).toEqual({
        sessionId: session.id,
        workerId: embeddedWorkerId,
        userId: 'test-user-id',
      });

      // The terminal-agent-path token minted earlier is untouched by the
      // embedded-agent activation -- both tokens coexist in one registry.
      expect(sharedRegistry.verify(terminalWorkerToken)).not.toBeNull();

      // Revocation is scoped per worker: revoking the embedded worker's
      // token must not clear the terminal-agent-path token that shares the
      // same registry instance.
      sharedRegistry.revokeByWorker(embeddedWorkerId);
      expect(sharedRegistry.verify(embeddedWorkerToken)).toBeNull();
      expect(sharedRegistry.verify(terminalWorkerToken)).not.toBeNull();

      // Teardown: deactivate to avoid leaving the fake subprocess's
      // exit-observer awaiting forever past the test (mirrors the
      // `threads the spawnAsUserFn option...` test's teardown pattern).
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, embeddedWorkerId);
      simulateExit(0);
      await deactivatePromise;
    });
  });

  describe('lookupOsUserFn / runAsUserImpl passthrough to WorkerManager', () => {
    // SessionManagerOptions.lookupOsUserFn / .runAsUserImpl are threaded
    // straight through to the WorkerManager constructor's own optional DI
    // params (see worker-manager.ts's constructor, params 5-6). Without this
    // passthrough, WorkerManager falls back to its own defaults (the real
    // `lookupOsUser` / `runAsUser`) -- for `runAsUserImpl` that means a REAL
    // `Bun.spawn(['sh', '-c', ...])` subprocess, since
    // activateAgentWorkerPty's prompt-file write is not gated on AUTH_MODE
    // and fires for any activated agent worker carrying a non-empty
    // `initialPrompt`. These tests prove the passthrough by injecting a
    // distinguishable fake and observing it actually fires.

    /**
     * Command-discriminating fake `runAsUser`, mirroring the pattern already
     * used in worker-manager.test.ts / mcp-server.test.ts:
     * writeUserOwnedSecretFile's command contains `cat >`.
     */
    function createCapturingRunAsUser() {
      const writeCalls: RunAsUserOpts[] = [];
      const fake: typeof runAsUser = async (opts) => {
        if (opts.command.includes('cat >')) {
          writeCalls.push(opts);
        }
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      return { fake, writeCalls };
    }

    it('threads runAsUserImpl through to WorkerManager: activating an agent worker with a non-empty initialPrompt calls the injected fake', async () => {
      const { fake: runAsUserImpl, writeCalls } = createCapturingRunAsUser();
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        runAsUserImpl,
      });

      await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        initialPrompt: 'Hello from the runAsUserImpl passthrough test',
      });

      // If SessionManager had NOT threaded `runAsUserImpl` through to its
      // WorkerManager constructor call, WorkerManager would have fallen
      // back to its own default (the real `runAsUser`) and this fake would
      // never have observed a call -- the real subprocess would instead
      // have tried (and, against this test's synthetic AGENT_CONSOLE_HOME,
      // failed) to write to the real filesystem.
      expect(writeCalls.length).toBe(1);
      expect(writeCalls[0].command).toContain('cat >');
      expect(writeCalls[0].stdin).toBe('Hello from the runAsUserImpl passthrough test');
    });

    it('threads lookupOsUserFn through to WorkerManager: multi-user prompt-file activation resolves the destination directory from the injected fake', async () => {
      const originalAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = 'multi-user';
      try {
        const { fake: runAsUserImpl, writeCalls } = createCapturingRunAsUser();
        const distinguishableHomeDir = '/home/lookup-passthrough-fake-homedir';
        const lookupOsUserFn: LookupOsUserFn = async () => ({ uid: 4242, homeDir: distinguishableHomeDir });

        // Resolve session.createdBy -> a username different from the real
        // OS user running this test process, so WorkerManager's
        // shouldElevateForUser(...) actually takes the elevated branch that
        // consults lookupOsUserFn (mirrors the stub UserRepository pattern
        // used by the "resolveSpawnUsername wiring" describe block above).
        const stubUserRepo: UserRepository = {
          async upsertByOsUid(): Promise<AuthUser> {
            throw new Error('upsertByOsUid not used by this test');
          },
          async findById(id: string): Promise<AuthUser | null> {
            if (id === 'user-alice-uuid') {
              return { id, username: 'alice', homeDir: '/home/alice' };
            }
            return null;
          },
          async findByUsername() { return null; },
          async findAll() { return []; },
          async getOsUidById(): Promise<number | null | undefined> {
            throw new Error('getOsUidById not used by this test');
          },
          async refreshOsIdentity(): Promise<AuthUser> {
            throw new Error('refreshOsIdentity not used by this test');
          },
          async getPreferences(): Promise<null> {
            return null;
          },
          async setPreferences(): Promise<boolean> {
            return true;
          },
        };

        const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
        const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
          userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          pathExists: mockPathExists,
          jobQueue: testJobQueue,
          agentManager,
          mcpTokenRegistry: new McpTokenRegistry(),
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
          userRepository: stubUserRepo,
          runAsUserImpl,
          lookupOsUserFn,
          // This test exercises the lookupOsUserFn passthrough for the
          // prompt-file write, not cwd existence -- the elevated branch
          // would otherwise shell out to a real `test -d` against a path
          // that only exists in this test's fixture, not on real disk
          // (Issue #1892).
          assertSpawnCwdFn: async () => {},
        });

        await manager.createSession(
          {
            type: 'quick',
            locationPath: '/test/path',
            agentId: CLAUDE_CODE_AGENT_ID,
            initialPrompt: 'Hello from the lookupOsUserFn passthrough test',
          },
          { createdBy: 'user-alice-uuid' },
        );

        // With AUTH_MODE=multi-user and a resolved createdBy, WorkerManager
        // also mints an MCP token (a separate `cat >` write to a sibling
        // `.agent-console/mcp-tokens/` file, using the SAME lookupOsUserFn
        // seam) alongside the prompt-file write -- discriminate by the
        // `.prompt` destination suffix rather than asserting on write count,
        // so this test isolates the prompt-file write specifically.
        const promptWrite = writeCalls.find((c) => c.command.includes('.prompt'));
        expect(promptWrite).toBeDefined();
        // If SessionManager had NOT threaded `lookupOsUserFn` through to its
        // WorkerManager constructor call, WorkerManager would have fallen
        // back to its own default (the real `lookupOsUser`, an OS-level
        // dscl/getent lookup) and the write destination would not carry
        // this fake's distinguishable homeDir.
        expect(promptWrite!.command).toContain(distinguishableHomeDir);
      } finally {
        if (originalAuthMode === undefined) {
          delete process.env.AUTH_MODE;
        } else {
          process.env.AUTH_MODE = originalAuthMode;
        }
      }
    });
  });

  describe('initial-prompt injected callback wiring (Issue #1236)', () => {
    // SessionManager wires WorkerManager.setOnInitialPromptInjected in its
    // constructor to mark session.initialPromptDelivered = true and persist
    // it. These tests exercise the real end-to-end shipping path: create a
    // session with a non-empty initialPrompt for a terminal-agent worker
    // (the mock PTY factory auto-emits the login-shell sentinel synchronously
    // on activation, so the injection write -- and this callback -- fires
    // before createSession's promise resolves).
    function createNoopRunAsUser(): typeof runAsUser {
      return (async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false })) as typeof runAsUser;
    }

    it('sets session.initialPromptDelivered = true after the terminal-agent worker injects the prompt', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        runAsUserImpl: createNoopRunAsUser(),
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        initialPrompt: 'Hello from the injected-callback wiring test',
      });

      expect(session.initialPromptDelivered).toBe(true);

      // Also confirm the flag round-trips through getSession (reads the same
      // in-memory session the callback mutated).
      const fetched = manager.getSession(session.id);
      expect(fetched?.initialPromptDelivered).toBe(true);
    });

    it('does not re-persist or throw when the callback fires again for an already-delivered session', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        runAsUserImpl: createNoopRunAsUser(),
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        initialPrompt: 'Hello from the re-fire guard test',
      });
      expect(session.initialPromptDelivered).toBe(true);

      // Re-trigger the sentinel path on the same worker: simulate another
      // exit + no-op re-emit is unnecessary here since the callback itself
      // is idempotent by construction (guarded on session.initialPromptDelivered);
      // directly re-invoke the underlying WorkerManager callback via a second
      // PTY sentinel emission is not straightforward from this layer, so
      // this test instead confirms the guard holds when the flag is already
      // true and a second worker is created for the same session (an
      // add-worker-route worker is never eligible, so it must not flip
      // anything, and the session must not throw or corrupt state).
      const worker = await manager.createWorker(session.id, { type: 'terminal' });
      expect(worker).not.toBeNull();

      const fetched = manager.getSession(session.id);
      expect(fetched?.initialPromptDelivered).toBe(true);
    });

    it('does not throw when invoked for an unknown sessionId', async () => {
      // Capture the callback SessionManager registers with WorkerManager
      // (spyOn defaults to call-through, so registration itself is
      // unaffected) and invoke it directly with a sessionId that was never
      // created -- the callback's `getSession` lookup must miss cleanly.
      const registerSpy = spyOn(WorkerManager.prototype, 'setOnInitialPromptInjected');
      try {
        const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
        await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
          userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          pathExists: mockPathExists,
          jobQueue: testJobQueue,
          agentManager,
          mcpTokenRegistry: new McpTokenRegistry(),
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
        });

        expect(registerSpy).toHaveBeenCalledTimes(1);
        const registeredCallback = registerSpy.mock.calls[0][0];
        expect(() => registeredCallback('non-existent-session', 'non-existent-worker')).not.toThrow();
      } finally {
        registerSpy.mockRestore();
      }
    });
  });

  describe('deleteWorker', () => {
    it('should delete a worker from session', async () => {
      const manager = await getSessionManager();

      const sessionRequest: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(sessionRequest);
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const result = await manager.deleteWorker(session.id, workerId);

      expect(result).toBe(true);
      const updatedSession = manager.getSession(session.id);
      expect(updatedSession?.workers.find((w: Worker) => w.id === workerId)).toBeUndefined();
    });

    it('writes the session without the worker on a transaction when a database handle is injected', async () => {
      const repo = await createTestSessionRepository();
      const saveSpy = spyOn(repo, 'save');
      const manager = await getSessionManager({ sessionRepository: repo, db: getDatabase() });
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const workerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;
      saveSpy.mockClear();

      expect(await manager.deleteWorker(session.id, workerId)).toBe(true);

      expect(saveSpy).toHaveBeenCalledTimes(1);
      const [persisted, executor] = saveSpy.mock.calls[0];
      expect(persisted.workers.find((w) => w.id === workerId)).toBeUndefined();
      expect(executor?.isTransaction).toBe(true);
    });

    it('should return false for non-existent worker', async () => {
      const manager = await getSessionManager();

      const sessionRequest: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const session = await manager.createSession(sessionRequest);
      const result = await manager.deleteWorker(session.id, 'non-existent');
      expect(result).toBe(false);
    });
  });

  describe('getSession', () => {
    it('should return session by id', async () => {
      const manager = await getSessionManager();

      const request: CreateSessionRequest = {
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      };

      const created = await manager.createSession(request);
      const retrieved = manager.getSession(created.id);

      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe(created.id);
    });

    it('should return undefined for non-existent session', async () => {
      const manager = await getSessionManager();

      const session = manager.getSession('non-existent');
      expect(session).toBeUndefined();
    });

    it('should preserve parent fields when retrieving session', async () => {
      const manager = await getSessionManager();

      const created = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
        parentSessionId: 'parent-sess-abc',
        parentWorkerId: 'parent-wkr-xyz',
      });

      const retrieved = manager.getSession(created.id);

      expect(retrieved).toBeDefined();
      expect(retrieved?.parentSessionId).toBe('parent-sess-abc');
      expect(retrieved?.parentWorkerId).toBe('parent-wkr-xyz');
    });
  });

  describe('setInitialPromptDeliveredForTest', () => {
    it('sets initialPromptDelivered on the live internal session, visible through getSession', async () => {
      const manager = await getSessionManager();

      const created = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      expect(manager.getSession(created.id)?.initialPromptDelivered).not.toBe(true);

      manager.setInitialPromptDeliveredForTest(created.id, true);

      expect(manager.getSession(created.id)?.initialPromptDelivered).toBe(true);
    });

    it('throws for a non-existent session id', async () => {
      const manager = await getSessionManager();

      expect(() => manager.setInitialPromptDeliveredForTest('non-existent', true)).toThrow(
        'Session not found: non-existent'
      );
    });
  });

  describe('isShared wiring (sharedAccountLookup option)', () => {
    // These tests verify that the `sharedAccountLookup` option on
    // SessionManager.create() is forwarded to SessionConverterService and
    // used to derive `Session.isShared` on the public surface. The
    // converter's own derivation logic (boundary cases for createdBy ===
    // null / undefined / shared / regular) is exhaustively covered in
    // session-converter-service.test.ts; this suite only verifies the
    // wiring contract from SessionManager's perspective.

    it('forwards sharedAccountLookup to the converter so isShared is true when createdBy is a shared-account user-id', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        sharedAccountLookup: {
          isSharedUserId: (userId: string) => userId === 'shared-account-uuid',
        },
      });

      const created = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'shared-account-uuid', initiatedBy: 'caller-user-id' },
      );

      expect(created.isShared).toBe(true);

      // getSession() also runs through toPublicSession; verify the wiring
      // is consistent across both code paths.
      const retrieved = manager.getSession(created.id);
      expect(retrieved?.isShared).toBe(true);
    });

    it('forwards sharedAccountLookup so isShared is false when createdBy is a regular user-id', async () => {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        sharedAccountLookup: {
          isSharedUserId: (userId: string) => userId === 'shared-account-uuid',
        },
      });

      const created = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'regular-user-uuid' },
      );

      expect(created.isShared).toBe(false);
      expect(typeof created.isShared).toBe('boolean');
    });

    it('falls back to a never-shared lookup when sharedAccountLookup is omitted (default behaviour)', async () => {
      // The default factory (`getSessionManager`) does not pass
      // sharedAccountLookup. Per the SessionManager option's documented
      // fallback (`{ isSharedUserId: () => false }`), every session must
      // report isShared === false regardless of createdBy.
      const manager = await getSessionManager();

      const created = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        // Even a user-id that LOOKS shared must come back as false because
        // the default lookup ignores its argument and always returns false.
        { createdBy: 'shared-account-uuid' },
      );

      expect(created.isShared).toBe(false);
      expect(typeof created.isShared).toBe('boolean');

      const retrieved = manager.getSession(created.id);
      expect(retrieved?.isShared).toBe(false);
    });
  });

  /** A fully typed UserRepository whose only live method is `findById`; every other method fails loudly if reached. */
  function createStubUserRepository(findById: (id: string) => Promise<AuthUser | null>): UserRepository {
    return {
      async upsertByOsUid(): Promise<AuthUser> {
        throw new Error('upsertByOsUid not used by this test');
      },
      findById,
      async findByUsername() { return null; },
      async findAll() { return []; },
      async getOsUidById(): Promise<number | null | undefined> {
        throw new Error('getOsUidById not used by this test');
      },
      async refreshOsIdentity(): Promise<AuthUser> {
        throw new Error('refreshOsIdentity not used by this test');
      },
      async getPreferences(): Promise<null> {
        return null;
      },
      async setPreferences(): Promise<boolean> {
        return true;
      },
    };
  }

  describe('createdByUsername wiring (usernameLookup option)', () => {
    // Verifies the SessionManager → UsernameLookupService → UserRepository wiring
    // for the createdByUsername derived field. The converter's own derivation
    // boundary cases are covered in session-converter-service.test.ts; this
    // suite verifies that createSession primes the cache so the returned
    // public session carries the resolved username.

    it('primes the username cache during createSession so the returned session carries createdByUsername', async () => {
      // Stub UserRepository that records findById calls and resolves a
      // specific UUID. Wrapped in the real UsernameLookupService so we
      // exercise the production prime path end-to-end.
      const findByIdCalls: string[] = [];
      const stubUserRepo = createStubUserRepository(async (id) => {
        findByIdCalls.push(id);
        return id === 'user-alice-uuid' ? { id, username: 'alice', homeDir: '/home/alice' } : null;
      });
      const usernameLookup = new UsernameLookupService(stubUserRepo);

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        usernameLookup,
      });

      const created = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'user-alice-uuid' },
      );

      // createSession must have primed the cache via UserRepository.findById,
      // and toPublicSession must have read the warm cache.
      expect(findByIdCalls).toContain('user-alice-uuid');
      expect(created.createdByUsername).toBe('alice');

      // getSession() also runs through toPublicSession with the same cache.
      const retrieved = manager.getSession(created.id);
      expect(retrieved?.createdByUsername).toBe('alice');
    });

    it('primeActiveSessionUsernames primes the createdBy of every in-memory session, and is a no-op without a real lookup', async () => {
      const stubUserRepo = createStubUserRepository(async (id) => ({ id, username: `name-of-${id}`, homeDir: '/home/x' }));
      const usernameLookup = new UsernameLookupService(stubUserRepo);
      const primeMany = spyOn(usernameLookup, 'primeMany');

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        usernameLookup,
      });
      await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' }, { createdBy: 'u-1' });
      await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' }, { createdBy: 'u-2' });
      await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      primeMany.mockClear();

      await manager.primeActiveSessionUsernames();

      expect(primeMany).toHaveBeenCalledTimes(1);
      expect([...(primeMany.mock.calls[0]![0] as string[])].sort()).toEqual(['u-1', 'u-2']);

      // Default manager (null lookup): resolves without touching anything.
      const plain = await getSessionManager();
      await expect(plain.primeActiveSessionUsernames()).resolves.toBeUndefined();
    });
  });

  describe('getAllSessions', () => {
    it('should return empty array when no sessions', async () => {
      const manager = await getSessionManager();

      const sessions = manager.getAllSessions();
      expect(sessions).toEqual([]);
    });

    it('should return all sessions', async () => {
      const manager = await getSessionManager();

      await manager.createSession({ type: 'quick', locationPath: '/path/1', agentId: 'claude-code' });
      await manager.createSession({ type: 'quick', locationPath: '/path/2', agentId: 'claude-code' });

      const sessions = manager.getAllSessions();
      expect(sessions.length).toBe(2);
    });
  });

  describe('writeWorkerInput', () => {
    it('should write input to PTY', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const result = manager.writeWorkerInput(session.id, workerId, 'hello');

      expect(result).toBe(true);
      expect(ptyFactory.instances[0].writtenData).toContain('hello');
    });

    it('should return false for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = manager.writeWorkerInput('non-existent', 'worker-1', 'hello');
      expect(result).toBe(false);
    });
  });

  describe('sendMessage', () => {
    // Longer than every delayed write of one message (150ms apart), shorter than the PTY exit timeout.
    const ALL_DELAYED_WRITES_MS = 1000;

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should inject content only when no files provided', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'hello world');
      expect(message).not.toBeNull();
      expect(ptyFactory.instances[0].writtenData).toContain('hello world');
    });

    it('should preserve LF newlines as soft newlines in multi-line content (Issue #660)', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'line1\nline2\nline3');
      expect(message).not.toBeNull();
      // Content stored in message should retain original newlines
      expect(message!.content).toBe('line1\nline2\nline3');
      // PTY input must preserve newlines as soft newlines (\n), not submit (\r).
      // Converting to \r would split this into 3 separate submissions to the agent.
      const pty = ptyFactory.instances[0];
      expect(pty.writtenData).toContain('line1\nline2\nline3');
      expect(pty.writtenData).not.toContain('line1\rline2\rline3');
    });

    it('should normalize CRLF line endings from form submissions to LF', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Browser form submissions normalize line endings to \r\n
      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'line1\r\nline2\r\nline3');
      expect(message).not.toBeNull();
      expect(message!.content).toBe('line1\r\nline2\r\nline3');
      const pty = ptyFactory.instances[0];
      // \r\n should be normalized to a single \n (soft newline), preserving body
      // structure without triggering submit. See Issue #660.
      expect(pty.writtenData).toContain('line1\nline2\nline3');
      expect(pty.writtenData).not.toContain('\r\r');
      expect(pty.writtenData).not.toContain('line1\rline2\rline3');
    });

    it('should inject content with file paths when files provided', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const pty = ptyFactory.instances[0];
      const writtenBefore = pty.writtenData.length;
      jest.useFakeTimers();

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'check these', [
        { path: '/tmp/file1.txt', mimeType: 'text/plain' },
        { path: '/tmp/file2.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();

      // First part is sent immediately
      expect(pty.writtenData.slice(writtenBefore)).toEqual(['check these']);

      // A live worker gets every delayed part, in order, then the final Enter
      jest.advanceTimersByTime(ALL_DELAYED_WRITES_MS);
      expect(pty.writtenData.slice(writtenBefore)).toEqual([
        'check these',
        '\r/tmp/file1.txt',
        '\r/tmp/file2.txt',
        '\r',
      ]);
    });

    it('should inject files only when content is empty', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      jest.useFakeTimers();

      const message = await manager.sendMessage(session.id, null, agentWorker.id, '', [
        { path: '/tmp/file1.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();

      // First part (file path) is sent immediately
      const pty = ptyFactory.instances[0];
      expect(pty.writtenData).toContain('/tmp/file1.txt');

      // Final Enter follows
      jest.advanceTimersByTime(ALL_DELAYED_WRITES_MS);
      expect(pty.writtenData.at(-1)).toBe('\r');
    });

    it('should return null for non-existent session', async () => {
      const manager = await getSessionManager();
      const result = await manager.sendMessage('non-existent', null, 'worker-1', 'hello');
      expect(result).toBeNull();
    });

    it('should not throw when session is deleted before delayed writes fire', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Send a message with file paths, which schedules delayed writes via setTimeout
      jest.useFakeTimers();
      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'check these', [
        { path: '/tmp/file1.txt', mimeType: 'text/plain' },
        { path: '/tmp/file2.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();

      const pty = ptyFactory.instances[0];
      const writtenCountBeforeDelete = pty.writtenData.length;

      // Immediately delete the session before the delayed writes fire
      await manager.deleteSession(session.id);

      jest.advanceTimersByTime(ALL_DELAYED_WRITES_MS);

      // No additional PTY writes should have occurred after deletion
      expect(pty.writtenData.length).toBe(writtenCountBeforeDelete);
    });

    it('should not throw when worker is deleted before delayed writes fire', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Create a second worker so the session remains valid after deleting one
      await manager.createWorker(session.id, { type: 'terminal' });

      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Send a message with file paths targeting the agent worker, which schedules delayed writes
      jest.useFakeTimers();
      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'check these', [
        { path: '/tmp/file1.txt', mimeType: 'text/plain' },
        { path: '/tmp/file2.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();

      const pty = ptyFactory.instances[0];
      const writtenCountBeforeDelete = pty.writtenData.length;

      // Delete only the target worker (not the whole session) before delayed writes fire
      await manager.deleteWorker(session.id, agentWorker.id);

      // Session should still exist (the terminal worker remains)
      expect(manager.getSession(session.id)).toBeDefined();

      jest.advanceTimersByTime(ALL_DELAYED_WRITES_MS);

      // No additional PTY writes should have occurred after the worker was deleted
      expect(pty.writtenData.length).toBe(writtenCountBeforeDelete);
    });

    // The worker stays in the session until its PTY has exited, so delayed writes must also
    // be dropped while an operation that ends the worker is still waiting for that exit.
    const endingOperations: Array<{
      name: string;
      end: (manager: SessionManager, sessionId: string, workerId: string) => Promise<unknown>;
    }> = [
      { name: 'the worker is being deleted', end: (m, s, w) => m.deleteWorker(s, w) },
      { name: 'the session is being deleted', end: (m, s) => m.deleteSession(s) },
      { name: 'the session is being force-deleted', end: (m, s) => m.forceDeleteSession(s) },
      { name: 'the session is being paused', end: (m, s) => m.pauseSession(s, 'user') },
      {
        // Worktree removal kills the workers under the deletion lock, before any deletion has started.
        name: "the session's worktree is being removed",
        end: (m, s) => {
          m.acquireSessionDeletionLock(s);
          return m.killSessionWorkers(s).finally(() => m.releaseSessionDeletionLock(s));
        },
      },
    ];

    for (const { name, end } of endingOperations) {
      it(`should drop delayed writes while ${name} and its PTY has not exited`, async () => {
        const manager = await getSessionManager();
        const session = await manager.createSession({
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-branch',
          agentId: 'claude-code',
        });
        const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
        const pty = ptyFactory.instances[0];
        const killCalled = new Promise<void>((resolve) => {
          pty.kill = () => resolve();
        });
        const writtenBefore = pty.writtenData.length;
        jest.useFakeTimers();

        await manager.sendMessage(session.id, null, agentWorker.id, 'check these', [
          { path: '/tmp/file1.txt', mimeType: 'text/plain' },
        ]);
        const ending = end(manager, session.id, agentWorker.id);
        await killCalled;
        jest.advanceTimersByTime(ALL_DELAYED_WRITES_MS);

        expect(pty.writtenData.slice(writtenBefore)).toEqual(['check these']);

        await pty.simulateExit(0);
        await ending;
      });
    }

    it('should use injected PtyMessageInjectionService when provided', async () => {
      const injectCalls: Array<{ sessionId: string; workerId: string; content: string; filePaths?: string[]; isAsking?: boolean }> = [];
      const mockInjectionService = new PtyMessageInjectionService(
        () => true,
        () => true,
      );
      // Spy on injectMessage to verify delegation
      const originalInject = mockInjectionService.injectMessage.bind(mockInjectionService);
      mockInjectionService.injectMessage = (sessionId, workerId, content, filePaths, isAsking) => {
        injectCalls.push({ sessionId, workerId, content, filePaths, isAsking });
        return originalInject(sessionId, workerId, content, filePaths, isAsking);
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        ptyMessageInjectionService: mockInjectionService,
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'hello via DI');
      expect(message).not.toBeNull();
      expect(injectCalls).toHaveLength(1);
      expect(injectCalls[0].content).toBe('hello via DI');
      expect(injectCalls[0].sessionId).toBe(session.id);
      expect(injectCalls[0].workerId).toBe(agentWorker.id);
    });

    it('derives a plain string[] of paths from attachments for injectMessage (PTY branch shape unaffected by Issue #1571)', async () => {
      const injectCalls: Array<{ filePaths?: string[] }> = [];
      const mockInjectionService = new PtyMessageInjectionService(
        () => true,
        () => true,
      );
      const originalInject = mockInjectionService.injectMessage.bind(mockInjectionService);
      mockInjectionService.injectMessage = (sessionId, workerId, content, filePaths, isAsking) => {
        injectCalls.push({ filePaths });
        return originalInject(sessionId, workerId, content, filePaths, isAsking);
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        ptyMessageInjectionService: mockInjectionService,
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'check these', [
        { path: '/tmp/x.png', mimeType: 'image/png' },
        { path: '/tmp/y.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();
      expect(injectCalls).toHaveLength(1);
      expect(injectCalls[0].filePaths).toEqual(['/tmp/x.png', '/tmp/y.txt']);
    });

    it('should pass isAsking=true to injectMessage when the target worker is in the asking state (Issue #792)', async () => {
      const injectCalls: Array<{ isAsking?: boolean }> = [];
      const mockInjectionService = new PtyMessageInjectionService(
        () => true,
        () => true,
      );
      const originalInject = mockInjectionService.injectMessage.bind(mockInjectionService);
      mockInjectionService.injectMessage = (sessionId, workerId, content, filePaths, isAsking) => {
        injectCalls.push({ isAsking });
        return originalInject(sessionId, workerId, content, filePaths, isAsking);
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        ptyMessageInjectionService: mockInjectionService,
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Force the target worker into the asking state.
      manager.getWorkerActivityState = (sessionId: string, workerId: string) =>
        sessionId === session.id && workerId === agentWorker.id ? 'asking' : 'idle';

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'answer to prompt');
      expect(message).not.toBeNull();
      expect(injectCalls).toHaveLength(1);
      expect(injectCalls[0].isAsking).toBe(true);
    });

    it('should pass isAsking=false to injectMessage when the target worker is not asking (Issue #792)', async () => {
      const injectCalls: Array<{ isAsking?: boolean }> = [];
      const mockInjectionService = new PtyMessageInjectionService(
        () => true,
        () => true,
      );
      const originalInject = mockInjectionService.injectMessage.bind(mockInjectionService);
      mockInjectionService.injectMessage = (sessionId, workerId, content, filePaths, isAsking) => {
        injectCalls.push({ isAsking });
        return originalInject(sessionId, workerId, content, filePaths, isAsking);
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        ptyMessageInjectionService: mockInjectionService,
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Worker is idle (not asking).
      manager.getWorkerActivityState = () => 'idle';

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'normal message');
      expect(message).not.toBeNull();
      expect(injectCalls).toHaveLength(1);
      expect(injectCalls[0].isAsking).toBe(false);
    });

    it('should return null when injected PtyMessageInjectionService returns false', async () => {
      const mockInjectionService = new PtyMessageInjectionService(
        () => true,
        () => true,
      );
      // Override injectMessage to always fail
      mockInjectionService.injectMessage = () => false;

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        ptyMessageInjectionService: mockInjectionService,
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const message = await manager.sendMessage(session.id, null, agentWorker.id, 'should fail');
      expect(message).toBeNull();
    });
  });

  describe('sendMessage: embedded-agent target (Issue #1260 PR-2)', () => {
    // Mirrors the `sendMessage` async-shape / embedded-worker facade patterns
    // exercised above and in `delegate-embedded-agent-activation.test.ts`.
    const STUB_DEF = {
      id: 'stub-def-1260',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    // Issue #1630: an openai-api definition that explicitly declares it CAN
    // see images -- the sibling of STUB_DEF above, which leaves
    // `supportsImages` unset (default false/"cannot view images").
    const VISION_STUB_DEF = {
      ...STUB_DEF,
      id: 'stub-def-1630-vision',
      provider: { ...STUB_DEF.provider, supportsImages: true },
    };

    // Issue #1630: claude-sdk has no `supportsImages` capability gate at
    // all -- always image-capable, see attachment-content.ts's
    // buildClaudeSdkUserContent.
    const CLAUDE_SDK_STUB_DEF = {
      id: 'stub-def-1630-claude-sdk',
      name: 'Stub Claude SDK',
      engine: 'claude-sdk' as const,
      isBuiltIn: false,
      provider: { model: 'claude-sonnet' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    function makeFakeEmbeddedSpawn(): {
      fn: SpawnAsUserFn;
      captured: unknown[];
      stdinWrites: string[];
      pushLine: (obj: unknown) => void;
      simulateExit: (code: number) => void;
    } {
      const captured: unknown[] = [];
      const stdinWrites: string[] = [];

      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });

      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
      let exitSimulated = false;
      const simulateExit = (code: number) => {
        if (exitSimulated) return;
        exitSimulated = true;
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };

      const encoder = new TextEncoder();
      const pushLine = (obj: unknown) => {
        stdoutCtrl.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
      };

      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          stdinWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };

      const subprocess: FakeSubprocess = { pid: 7000, exited, stdin, stdout, stderr, kill: () => {} };

      const fn: SpawnAsUserFn = (opts) => {
        captured.push(opts);
        return toSpawnAsUserResult({ subprocess, stdin });
      };

      return { fn, captured, stdinWrites, pushLine, simulateExit };
    }

    async function setupManager(fake: ReturnType<typeof makeFakeEmbeddedSpawn>, defs: Map<string, EmbeddedAgentDefinition>) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => defs.get(id) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fake.fn,
      });
    }

    async function createEmbeddedWorker(
      manager: Awaited<ReturnType<typeof setupManager>>,
      embeddedAgentId: string = STUB_DEF.id,
    ): Promise<{ sessionId: string; workerId: string }> {
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', embeddedAgentId },
        { createdBy: 'test-user-id' },
      );
      const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent')!;
      return { sessionId: session.id, workerId: worker.id };
    }

    it('activates a deactivated embedded-agent target and delivers the message', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      expect(fake.captured.length).toBe(0);

      const message = await manager.sendMessage(sessionId, null, workerId, 'hello embedded');

      // Activated as a side effect of delivery.
      expect(fake.captured.length).toBe(1);
      expect(message).not.toBeNull();
      expect(message!.content).toBe('hello embedded');

      const userMessageWrite = fake.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; text?: string })
        .find((c) => c.type === 'user-message');
      expect(userMessageWrite).toBeDefined();
      expect(userMessageWrite!.text).toBe('hello embedded');

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    it('folds filePaths into the delivered text as a labelled block (no file-attachment concept for embedded targets, #1570)', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      const message = await manager.sendMessage(sessionId, null, workerId, 'check these', [
        { path: '/tmp/a.txt', mimeType: 'text/plain' },
        { path: '/tmp/b.txt', mimeType: 'text/plain' },
      ]);
      expect(message).not.toBeNull();

      const userMessageWrite = fake.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; text?: string })
        .find((c) => c.type === 'user-message');
      expect(userMessageWrite!.text).toBe('check these\n\nAttached files:\n- /tmp/a.txt\n- /tmp/b.txt');

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    it('forwards attachments through to the embedded-agent stdin command and the persisted event (Issue #1571)', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      const attachments = [
        { path: '/tmp/img.png', mimeType: 'image/png' },
      ];
      const message = await manager.sendMessage(sessionId, null, workerId, 'see this', attachments);
      expect(message).not.toBeNull();

      // The subprocess stdin command carries the attachments verbatim.
      const userMessageCommand = fake.stdinWrites
        .map((w) => JSON.parse(w) as { type: string; attachments?: unknown })
        .find((c) => c.type === 'user-message');
      expect(userMessageCommand!.attachments).toEqual(attachments);

      // The persisted/broadcast event mirrors the same attachments.
      const history = await manager.getWorkerOutputHistory(sessionId, workerId, 0);
      expect(history).not.toBeNull();
      const persistedEvent = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; attachments?: unknown })
        .find((event) => event.type === 'user-message');
      expect(persistedEvent?.attachments).toEqual(attachments);

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    // Issue #1630: the DELIVERED TEXT's "Attached files:" block omits an
    // image-mime attachment's path when the target can't see images, so the
    // model is never shown a path it has no legitimate use for. The
    // persisted/broadcast `attachments` field (asserted above, Issue #1571)
    // is a separate record and stays COMPLETE regardless -- restore
    // re-resolves images from it independently (see
    // embedded-agent-worker-service.ts). A non-image attachment's path is
    // always listed, in every case below, since it remains legitimately
    // readable through Read/Bash.
    describe('image-mime path omission in the delivered text (Issue #1630)', () => {
      const mixedAttachments = [
        { path: '/tmp/uploads/photo.png', mimeType: 'image/png' },
        { path: '/tmp/uploads/notes.txt', mimeType: 'text/plain' },
      ];

      it('omits the image path but keeps the non-image path for an openai-api target with supportsImages:false (unset default)', async () => {
        const fake = makeFakeEmbeddedSpawn();
        const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
        const { sessionId, workerId } = await createEmbeddedWorker(manager);

        const message = await manager.sendMessage(sessionId, null, workerId, 'see these', mixedAttachments);
        expect(message).not.toBeNull();

        const userMessageCommand = fake.stdinWrites
          .map((w) => JSON.parse(w) as { type: string; text?: string; attachments?: unknown })
          .find((c) => c.type === 'user-message');
        expect(userMessageCommand!.text).toBe('see these\n\nAttached files:\n- /tmp/uploads/notes.txt');
        // The attachments record itself stays complete (both entries).
        expect(userMessageCommand!.attachments).toEqual(mixedAttachments);

        const history = await manager.getWorkerOutputHistory(sessionId, workerId, 0);
        const persistedEvent = (history!.data as string)
          .split('\n')
          .filter((line: string) => line.length > 0)
          .map((line: string) => JSON.parse(line) as { type: string; attachments?: unknown })
          .find((event) => event.type === 'user-message');
        expect(persistedEvent?.attachments).toEqual(mixedAttachments);

        const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
        fake.simulateExit(0);
        await deactivatePromise;
      });

      it('keeps both paths for an openai-api target with supportsImages:true', async () => {
        const fake = makeFakeEmbeddedSpawn();
        const manager = await setupManager(fake, new Map([[VISION_STUB_DEF.id, VISION_STUB_DEF]]));
        const { sessionId, workerId } = await createEmbeddedWorker(manager, VISION_STUB_DEF.id);

        await manager.sendMessage(sessionId, null, workerId, 'see these', mixedAttachments);

        const userMessageCommand = fake.stdinWrites
          .map((w) => JSON.parse(w) as { type: string; text?: string })
          .find((c) => c.type === 'user-message');
        expect(userMessageCommand!.text).toBe(
          'see these\n\nAttached files:\n- /tmp/uploads/photo.png\n- /tmp/uploads/notes.txt',
        );

        const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
        fake.simulateExit(0);
        await deactivatePromise;
      });

      it('keeps both paths for a claude-sdk target, which has no supportsImages capability gate at all', async () => {
        const fake = makeFakeEmbeddedSpawn();
        const manager = await setupManager(fake, new Map([[CLAUDE_SDK_STUB_DEF.id, CLAUDE_SDK_STUB_DEF]]));
        const { sessionId, workerId } = await createEmbeddedWorker(manager, CLAUDE_SDK_STUB_DEF.id);

        await manager.sendMessage(sessionId, null, workerId, 'see these', mixedAttachments);

        const userMessageCommand = fake.stdinWrites
          .map((w) => JSON.parse(w) as { type: string; text?: string })
          .find((c) => c.type === 'user-message');
        expect(userMessageCommand!.text).toBe(
          'see these\n\nAttached files:\n- /tmp/uploads/photo.png\n- /tmp/uploads/notes.txt',
        );

        const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
        fake.simulateExit(0);
        await deactivatePromise;
      });
    });

    it('omits attachments entirely from both the stdin command and the persisted event when none are sent (byte-identical to pre-#1571, polarity pin)', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      const message = await manager.sendMessage(sessionId, null, workerId, 'no attachments here');
      expect(message).not.toBeNull();

      const userMessageCommand = fake.stdinWrites
        .map((w) => JSON.parse(w) as Record<string, unknown>)
        .find((c) => c.type === 'user-message');
      expect('attachments' in userMessageCommand!).toBe(false);

      const history = await manager.getWorkerOutputHistory(sessionId, workerId, 0);
      expect(history).not.toBeNull();
      const persistedEvent = (history!.data as string)
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as Record<string, unknown>)
        .find((event) => event.type === 'user-message');
      expect('attachments' in persistedEvent!).toBe(false);

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    it('delivers to an already-active-idle target without re-activating', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      expect(fake.captured.length).toBe(1);

      const message = await manager.sendMessage(sessionId, null, workerId, 'second message');
      // No re-spawn: activate-on-delivery is idempotent when already activated.
      expect(fake.captured.length).toBe(1);
      expect(message).not.toBeNull();

      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    it('rejects with EmbeddedMessageDeliveryError (TURN_IN_PROGRESS) when the target is mid-turn, without re-activation or delivery', async () => {
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, new Map([[STUB_DEF.id, STUB_DEF]]));
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      await manager.activateEmbeddedAgentWorker(sessionId, workerId);
      // First message admits the turn; the loop never reports idle, so the
      // turn stays active for the second call below.
      await manager.sendMessage(sessionId, null, workerId, 'first');
      expect(fake.captured.length).toBe(1);
      const stdinWritesBeforeSecond = fake.stdinWrites.length;

      let caught: unknown;
      try {
        await manager.sendMessage(sessionId, null, workerId, 'second');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmbeddedMessageDeliveryError);
      expect((caught as EmbeddedMessageDeliveryError).code).toBe('TURN_IN_PROGRESS');

      // No re-spawn attempted (already activated) and no additional stdin
      // write for the rejected message (delivery never reached the loop).
      expect(fake.captured.length).toBe(1);
      expect(fake.stdinWrites.length).toBe(stdinWritesBeforeSecond);

      // Teardown: clear the turn so deactivate's shutdown command isn't
      // rejected by a stale in-progress turn, then simulate exit.
      fake.pushLine({ v: 1, type: 'state', state: 'idle' });
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(sessionId, workerId);
      fake.simulateExit(0);
      await deactivatePromise;
    });

    it('propagates an unclassified (marker) activation failure verbatim, without attempting delivery', async () => {
      // Definition deleted between worker-creation and delivery -- runActivation
      // throws EmbeddedAgentActivationError('...definition not found (deleted)...'),
      // mirroring delegate-embedded-agent-activation.test.ts's marker-classified case.
      const defs = new Map([[STUB_DEF.id, STUB_DEF]]);
      const fake = makeFakeEmbeddedSpawn();
      const manager = await setupManager(fake, defs);
      const { sessionId, workerId } = await createEmbeddedWorker(manager);

      defs.delete(STUB_DEF.id);

      await expect(manager.sendMessage(sessionId, null, workerId, 'hello')).rejects.toThrow(
        'Embedded agent definition not found (deleted)',
      );
      expect(fake.captured.length).toBe(0); // never reached the spawn step
    });

    it('propagates a generic (non-marker) activation failure verbatim as a plain Error', async () => {
      const throwingFn: SpawnAsUserFn = () => {
        throw new Error('ENOENT: spawn bun');
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === STUB_DEF.id ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: throwingFn,
      });
      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', embeddedAgentId: STUB_DEF.id },
        { createdBy: 'test-user-id' },
      );
      const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent')!;

      await expect(manager.sendMessage(session.id, null, worker.id, 'hello')).rejects.toThrow('ENOENT: spawn bun');
      // Not wrapped in EmbeddedMessageDeliveryError -- that marker is reserved
      // for SendUserMessageResult ({ok:false}) failures, not activation failures.
      await expect(manager.sendMessage(session.id, null, worker.id, 'hello')).rejects.not.toBeInstanceOf(
        EmbeddedMessageDeliveryError,
      );
    });
  });

  describe('resizeWorker', () => {
    it('should resize PTY', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const result = manager.resizeWorker(session.id, workerId, 80, 24);

      expect(result).toBe(true);
      expect(ptyFactory.instances[0].currentCols).toBe(80);
      expect(ptyFactory.instances[0].currentRows).toBe(24);
    });

    it('should return false for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = manager.resizeWorker('non-existent', 'worker-1', 80, 24);
      expect(result).toBe(false);
    });
  });

  describe('killSessionWorkers', () => {
    it('should kill PTY processes but keep session in memory and persistence', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.killSessionWorkers(session.id);

      // PTY should be killed
      expect(ptyFactory.instances[0].killed).toBe(true);
      // Session should still exist in memory
      expect(manager.getSession(session.id)).toBeDefined();
      // Session should still be in persistence
      const savedData = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedData.length).toBe(1);
    });

    it('should be safe to call deleteSession after killSessionWorkers', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.killSessionWorkers(session.id);
      const result = await manager.deleteSession(session.id);

      expect(result).toBe(true);
      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('should do nothing for non-existent session', async () => {
      const manager = await getSessionManager();
      // Verifying it does not throw
      await manager.killSessionWorkers('non-existent');
    });
  });

  describe('deleteSession', () => {
    it('should delete session and remove from storage', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const result = await manager.deleteSession(session.id);

      expect(result).toBe(true);
      expect(ptyFactory.instances[0].killed).toBe(true);
      expect(manager.getSession(session.id)).toBeUndefined();

      // Check session was removed from persistence
      const savedData = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedData.length).toBe(0);
    });

    it('deletes the row on a transaction when a database handle is injected', async () => {
      const repo = await createTestSessionRepository();
      const deleteSpy = spyOn(repo, 'delete');
      const manager = await getSessionManager({ sessionRepository: repo, db: getDatabase() });
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      expect(await manager.deleteSession(session.id)).toBe(true);

      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy.mock.calls[0][1]?.isTransaction).toBe(true);
    });

    it('should return false for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = await manager.deleteSession('non-existent');
      expect(result).toBe(false);
    });

    it('sweeps the deleted session once, by its id, after the workers are killed', async () => {
      const sweepCalls: Array<{ sessionId: string; killedBeforeSweep: boolean }> = [];
      let sessionPty: (typeof ptyFactory.instances)[number] | undefined;
      const manager = await getSessionManager({
        sweepOrphanProcessesImpl: async (sessionId: string) => {
          sweepCalls.push({ sessionId, killedBeforeSweep: sessionPty?.killed === true });
          return { killedCount: 0, raw: { stdout: 'SWEPT=0\n', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false } };
        },
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      sessionPty = ptyFactory.instances[0];

      expect(await manager.deleteSession(session.id)).toBe(true);

      expect(sweepCalls).toEqual([{ sessionId: session.id, killedBeforeSweep: true }]);
    });

    describe('isDeleting marker', () => {
      // The kill is the first awaited step of the deletion service, so holding it holds the whole window.
      async function holdDeletion(method: 'deleteSession' | 'forceDeleteSession', outcome: 'resolve' | 'reject' = 'resolve') {
        const manager = await getSessionManager();
        const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let started = false;
        const killSpy = spyOn(manager['workerManager'], 'killWorker').mockImplementation(async () => {
          started = true;
          await gate;
          if (outcome === 'reject') throw new Error('kill failed');
        });
        const deletion = manager[method](session.id);
        for (let i = 0; i < 400 && !started; i++) await new Promise((resolve) => setTimeout(resolve, 5));
        expect(started).toBe(true);
        return { manager, session, release, deletion, killSpy };
      }

      for (const method of ['deleteSession', 'forceDeleteSession'] as const) {
        it(`${method}: isDeleting is true while the deletion is pending and false after it resolves`, async () => {
          const { manager, session, release, deletion, killSpy } = await holdDeletion(method);
          expect(manager.isDeleting(session.id)).toBe(true);
          expect(manager.isDeleting('another-session')).toBe(false);

          release();
          expect(await deletion).toBe(true);

          expect(manager.isDeleting(session.id)).toBe(false);
          killSpy.mockRestore();
        });

        it(`${method}: isDeleting is false again after the deletion rejects`, async () => {
          const { manager, session, release, deletion, killSpy } = await holdDeletion(method, 'reject');
          expect(manager.isDeleting(session.id)).toBe(true);

          release();
          await expect(deletion).rejects.toThrow('kill failed');

          expect(manager.isDeleting(session.id)).toBe(false);
          killSpy.mockRestore();
        });
      }

      // Overlapping deletions of one id: a delete joins any run in flight; a force joins a force, and replaces a
      // delete (running after it settles) -- the marker never drops in between.
      function fakeDeletionService(manager: Awaited<ReturnType<typeof getSessionManager>>) {
        const service = manager['sessionDeletionService'];
        const calls: string[] = [];
        const gates: Array<{ kind: 'delete' | 'force'; settle: (outcome: 'resolve' | 'reject', value?: boolean) => void }> = [];
        const impl = (kind: 'delete' | 'force') => async () => {
          calls.push(kind);
          return new Promise<boolean>((resolve, reject) => {
            gates.push({
              kind,
              settle: (outcome, value = true) => (outcome === 'resolve' ? resolve(value) : reject(new Error(`${kind} failed`))),
            });
          });
        };
        const del = spyOn(service, 'deleteSession').mockImplementation(impl('delete'));
        const force = spyOn(service, 'forceDeleteSession').mockImplementation(impl('force'));
        return { calls, gates, restore: () => { del.mockRestore(); force.mockRestore(); } };
      }
      const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

      it('delete + delete: the deletion service runs once and both callers get the same result', async () => {
        const manager = await getSessionManager();
        const fake = fakeDeletionService(manager);
        const first = manager.deleteSession('s-1');
        const second = manager.deleteSession('s-1');
        await tick();
        expect(fake.calls).toEqual(['delete']);
        expect(manager.isDeleting('s-1')).toBe(true);

        fake.gates[0].settle('resolve', true);
        expect(await first).toBe(true);
        expect(await second).toBe(true);
        expect(manager.isDeleting('s-1')).toBe(false);
        fake.restore();
      });

      it('force + force: the deletion service runs once', async () => {
        const manager = await getSessionManager();
        const fake = fakeDeletionService(manager);
        const first = manager.forceDeleteSession('s-1');
        const second = manager.forceDeleteSession('s-1');
        await tick();
        expect(fake.calls).toEqual(['force']);

        fake.gates[0].settle('resolve', true);
        expect(await Promise.all([first, second])).toEqual([true, true]);
        expect(manager.isDeleting('s-1')).toBe(false);
        fake.restore();
      });

      it('delete then force: two runs in order, the force returns its own result, the marker holds throughout', async () => {
        const manager = await getSessionManager();
        const fake = fakeDeletionService(manager);
        const del = manager.deleteSession('s-1');
        const force = manager.forceDeleteSession('s-1');
        await tick();
        expect(fake.calls).toEqual(['delete']);
        expect(manager.isDeleting('s-1')).toBe(true);

        fake.gates[0].settle('resolve', false);
        expect(await del).toBe(false);
        await tick();
        expect(fake.calls).toEqual(['delete', 'force']);
        expect(manager.isDeleting('s-1')).toBe(true);

        fake.gates[1].settle('resolve', true);
        expect(await force).toBe(true);
        expect(manager.isDeleting('s-1')).toBe(false);
        fake.restore();
      });

      it('force then delete: one run, and the delete gets the force result', async () => {
        const manager = await getSessionManager();
        const fake = fakeDeletionService(manager);
        const force = manager.forceDeleteSession('s-1');
        const del = manager.deleteSession('s-1');
        await tick();
        expect(fake.calls).toEqual(['force']);

        fake.gates[0].settle('resolve', true);
        expect(await Promise.all([force, del])).toEqual([true, true]);
        expect(manager.isDeleting('s-1')).toBe(false);
        fake.restore();
      });

      it('a rejecting delete followed by a force: the force still runs, the marker clears only after it settles', async () => {
        const manager = await getSessionManager();
        const fake = fakeDeletionService(manager);
        const del = manager.deleteSession('s-1');
        const force = manager.forceDeleteSession('s-1');
        await tick();
        expect(fake.calls).toEqual(['delete']);

        fake.gates[0].settle('reject');
        await expect(del).rejects.toThrow('delete failed');
        await tick();
        expect(fake.calls).toEqual(['delete', 'force']);
        expect(manager.isDeleting('s-1')).toBe(true);

        fake.gates[1].settle('resolve', true);
        expect(await force).toBe(true);
        expect(manager.isDeleting('s-1')).toBe(false);
        expect(() => manager['assertNotPausingOrDeleting']('s-1')).not.toThrow();
        fake.restore();
      });

      it('restoreWorker and createWorker reject with SessionDeletingError while the session is being deleted', async () => {
        const { manager, session, release, deletion, killSpy } = await holdDeletion('deleteSession');
        const agent = session.workers.find((w: Worker) => w.type === 'agent')!;
        const spawnsBefore = ptyFactory.instances.length;

        await expect(manager.restoreWorker(session.id, agent.id)).rejects.toBeInstanceOf(SessionDeletingError);
        await expect(manager.createWorker(session.id, { type: 'terminal', name: 'Shell' })).rejects.toBeInstanceOf(SessionDeletingError);
        expect(ptyFactory.instances.length).toBe(spawnsBefore);

        release();
        await deletion;
        killSpy.mockRestore();
      });
    });
  });

  describe('attachWorkerCallbacks / detachWorkerCallbacks', () => {
    it('should update callbacks on attach and return connection ID', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const newOnData = mock(() => {});
      const newOnExit = mock(() => {});
      const connectionId = manager.attachWorkerCallbacks(session.id, workerId, {
        onData: newOnData,
        onExit: newOnExit,
      });

      // Returns a connection ID (UUID string)
      expect(connectionId).not.toBeNull();
      expect(typeof connectionId).toBe('string');

      // Verify new callbacks are used
      ptyFactory.instances[0].simulateData('new data');
      // onData is called with (data, offset) where offset is the cumulative byte offset
      expect(newOnData).toHaveBeenCalledWith('new data', expect.any(Number), expect.any(Number));
    });

    it('should detach callbacks by connection ID', async () => {
      const manager = await getSessionManager();

      const onData = mock(() => {});
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const connectionId = manager.attachWorkerCallbacks(session.id, workerId, {
        onData,
        onExit: mock(() => {}),
      });

      expect(connectionId).not.toBeNull();
      manager.detachWorkerCallbacks(session.id, workerId, connectionId!);

      // Data should not trigger original callback after detach
      onData.mockClear();
      ptyFactory.instances[0].simulateData('after detach');

      // Original callback should not be called
      expect(onData).not.toHaveBeenCalled();
    });

    it('should support multiple concurrent connections', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const onData1 = mock(() => {});
      const onData2 = mock(() => {});

      const connId1 = manager.attachWorkerCallbacks(session.id, workerId, {
        onData: onData1,
        onExit: mock(() => {}),
      });

      const connId2 = manager.attachWorkerCallbacks(session.id, workerId, {
        onData: onData2,
        onExit: mock(() => {}),
      });

      // Both connections should have unique IDs
      expect(connId1).not.toBeNull();
      expect(connId2).not.toBeNull();
      expect(connId1).not.toBe(connId2);

      // Data should trigger both callbacks (with offset as second argument)
      ptyFactory.instances[0].simulateData('shared data');
      expect(onData1).toHaveBeenCalledWith('shared data', expect.any(Number), expect.any(Number));
      expect(onData2).toHaveBeenCalledWith('shared data', expect.any(Number), expect.any(Number));

      // Detaching one should not affect the other
      manager.detachWorkerCallbacks(session.id, workerId, connId1!);
      onData1.mockClear();
      onData2.mockClear();

      ptyFactory.instances[0].simulateData('after detach 1');
      expect(onData1).not.toHaveBeenCalled();
      expect(onData2).toHaveBeenCalledWith('after detach 1', expect.any(Number), expect.any(Number));
    });

    it('should return null for non-existent session', async () => {
      const manager = await getSessionManager();

      expect(manager.attachWorkerCallbacks('non-existent', 'worker-1', {
        onData: mock(() => {}),
        onExit: mock(() => {}),
      })).toBeNull();
      expect(manager.detachWorkerCallbacks('non-existent', 'worker-1', 'fake-conn-id')).toBe(false);
    });
  });

  describe('getWorkerActivityState', () => {
    it('should return idle state after PTY activation', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      const state = manager.getWorkerActivityState(session.id, workerId);

      // Initial state is 'idle' after PTY activation (ActivityDetector starts with 'idle')
      expect(state).toBe('idle');
    });

    it('should return undefined for non-existent session', async () => {
      const manager = await getSessionManager();

      const state = manager.getWorkerActivityState('non-existent', 'worker-1');
      expect(state).toBeUndefined();
    });
  });

  describe('setGlobalActivityCallback', () => {
    it('should call global callback with idle state on PTY activation', async () => {
      const manager = await getSessionManager();

      const globalCallback = mock(() => {});
      manager.setGlobalActivityCallback(globalCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Global callback should have been called with 'idle' state on PTY activation
      // (ActivityDetector starts with 'idle', so we notify immediately)
      expect(globalCallback).toHaveBeenCalledWith(session.id, workerId, 'idle');
    });

    it('should call global callback on activity state change', async () => {
      const manager = await getSessionManager();

      const globalCallback = mock(() => {});
      manager.setGlobalActivityCallback(globalCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Generate enough output to trigger 'active' state
      const pty = ptyFactory.instances[0];
      for (let i = 0; i < 25; i++) {
        pty.simulateData('output\n');
      }

      // Global callback should have been called with 'active' state
      expect(globalCallback).toHaveBeenCalledWith(session.id, workerId, 'active');
    });
  });

  describe('setGlobalActivityCallback and the notification outbox', () => {
    it('keeps calling the callback with idle after the outbox kick was wired in', async () => {
      const manager = await getSessionManager();
      const globalCallback = mock(() => {});
      manager.setGlobalActivityCallback(globalCallback);
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const workerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;
      const pty = ptyFactory.instances[0];
      for (let i = 0; i < 25; i++) pty.simulateData('output\n');
      globalCallback.mockClear();

      // A submit forces the detector back to idle.
      manager.writeWorkerInput(session.id, workerId, '\r');

      expect(globalCallback).toHaveBeenCalledWith(session.id, workerId, 'idle');
    });
  });

  describe('setGlobalWorkerExitCallback', () => {
    it('should call global callback on worker exit', async () => {
      const manager = await getSessionManager();

      const exitCallback = mock(() => {});
      manager.setGlobalWorkerExitCallback(exitCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Simulate PTY exit
      const pty = ptyFactory.instances[0];
      pty.simulateExit(0);

      // Global exit callback should have been called with session and worker info
      expect(exitCallback).toHaveBeenCalledWith(session.id, workerId, 0, 'unexpected');
    });

    it('should call global callback with non-zero exit code', async () => {
      const manager = await getSessionManager();

      const exitCallback = mock(() => {});
      manager.setGlobalWorkerExitCallback(exitCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Simulate PTY exit with non-zero code
      const pty = ptyFactory.instances[0];
      pty.simulateExit(1);

      // Global exit callback should have been called with the exit code
      expect(exitCallback).toHaveBeenCalledWith(session.id, workerId, 1, 'unexpected');
    });

    it('should call global callback for terminal worker exit', async () => {
      const manager = await getSessionManager();

      const exitCallback = mock(() => {});
      manager.setGlobalWorkerExitCallback(exitCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Create a terminal worker (index 1, since agent is index 0)
      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });
      expect(terminalWorker).not.toBeNull();

      // Find the terminal PTY (it should be the second one created)
      const terminalPtyIndex = ptyFactory.instances.length - 1;
      const terminalPty = ptyFactory.instances[terminalPtyIndex];
      terminalPty.simulateExit(0);

      // Global exit callback should have been called for the terminal worker
      expect(exitCallback).toHaveBeenCalledWith(session.id, terminalWorker!.id, 0, 'unexpected');
    });
  });

  describe('notifyRepositorySessionsUpdated', () => {
    async function setup() {
      const names: Record<string, string> = { 'repo-1': 'before', 'repo-2': 'untouched' };
      const manager = await getSessionManager({
        repositoryLookup: repositoryLookupFromSlug(async (id: string) => (names[id] ? id : undefined)),
        repositoryEnvLookup: makeRepositoryEnvLookup({
          mapping: (id: string) => (names[id] ? { name: names[id], path: `/test/${id}` } : undefined),
        }),
      });
      const create = (repositoryId: string, worktreeId: string, locationPath: string) =>
        manager.createSession({ type: 'worktree', locationPath, repositoryId, worktreeId, agentId: 'claude-code' });
      return { manager, names, create };
    }

    it('re-broadcasts session-updated for every live session of the repository, with the current repositoryName, and for no other', async () => {
      const { manager, names, create } = await setup();
      const a = await create('repo-1', 'wt-a', '/test/path');
      const b = await create('repo-1', 'wt-b', '/test/path');
      const other = await create('repo-2', 'wt-c', '/test/path');
      await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const updates: Array<{ id: string; repositoryName?: string }> = [];
      manager.setSessionLifecycleCallbacks({
        onSessionUpdated: (session) => {
          updates.push({ id: session.id, repositoryName: session.type === 'worktree' ? session.repositoryName : undefined });
        },
      });

      names['repo-1'] = 'after';
      manager.notifyRepositorySessionsUpdated('repo-1');

      expect(updates.map((u) => u.id).sort()).toEqual([a.id, b.id].sort());
      expect(updates.every((u) => u.repositoryName === 'after')).toBe(true);
      expect(updates.map((u) => u.id)).not.toContain(other.id);
    });

    it('sends nothing for a repository with no live session (not an error)', async () => {
      const { manager, create } = await setup();
      await create('repo-2', 'wt-c', '/test/path');
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      expect(() => manager.notifyRepositorySessionsUpdated('repo-1')).not.toThrow();

      expect(onSessionUpdated).not.toHaveBeenCalled();
    });
  });

  describe('publishPersistedSessionAsPaused', () => {
    it('emits session-paused for a paused session as persisted now, and is a no-op for a live or unknown session', async () => {
      const manager = await getSessionManager();
      const created = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });
      const onSessionPaused = mock((_session: unknown) => {});
      manager.setSessionLifecycleCallbacks({ onSessionPaused });

      await manager.publishPersistedSessionAsPaused(created.id); // live
      await manager.publishPersistedSessionAsPaused('unknown');
      expect(onSessionPaused).not.toHaveBeenCalled();

      await manager.pauseSession(created.id, 'user');
      onSessionPaused.mockClear();
      await manager.publishPersistedSessionAsPaused(created.id);

      expect(onSessionPaused).toHaveBeenCalledTimes(1);
      expect(onSessionPaused.mock.calls[0]![0]).toMatchObject({ id: created.id, activationState: 'hibernated' });
    });

    it('publishes nothing when the session is resumed while the persisted state is being read', async () => {
      const manager = await getSessionManager();
      const created = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });
      await manager.pauseSession(created.id, 'user');
      const onSessionPaused = mock((_session: unknown) => {});
      manager.setSessionLifecycleCallbacks({ onSessionPaused });

      // Hold the lookup that publishPersistedSessionAsPaused awaits until the resume has landed.
      const realLookup = manager.getPersistedSession.bind(manager);
      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
      const lookupSpy = spyOn(manager, 'getPersistedSession').mockImplementation(async (id: string) => {
        const persisted = await realLookup(id);
        await lookupGate;
        return persisted;
      });
      try {
        const publishing = manager.publishPersistedSessionAsPaused(created.id);
        await manager.resumeSession(created.id);
        releaseLookup();
        await publishing;
      } finally {
        lookupSpy.mockRestore();
      }

      expect(manager.getSession(created.id)).toBeDefined();
      expect(onSessionPaused).not.toHaveBeenCalled();
    });
  });

  describe('setSessionLifecycleCallbacks', () => {
    it('should call onSessionCreated when a session is created', async () => {
      const manager = await getSessionManager();

      const onSessionCreated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionCreated });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      expect(onSessionCreated).toHaveBeenCalledTimes(1);
      expect(onSessionCreated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
          type: 'quick',
          locationPath: '/test/path',
        })
      );
    });

    it('should call onSessionDeleted when a session is deleted', async () => {
      const manager = await getSessionManager();

      const onSessionDeleted = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionDeleted });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.deleteSession(session.id);

      expect(onSessionDeleted).toHaveBeenCalledTimes(1);
      expect(onSessionDeleted).toHaveBeenCalledWith(session.id);
    });

    it('should call onSessionUpdated when session metadata is updated', async () => {
      const manager = await getSessionManager();

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // updateSessionMetadata call under test.
      onSessionUpdated.mockClear();

      await manager.updateSessionMetadata(session.id, { title: 'New Title' });

      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
          title: 'New Title',
        })
      );
    });

    it('wires EmbeddedAgentWorkerService.onSessionUpdated to broadcast via sessionLifecycleCallbacks', async () => {
      // EmbeddedAgentWorkerService mutates and persists public worker state
      // (mcp server discovery status, activated) at several sites of its
      // own; the wiring under test is the single line connecting its
      // `onSessionUpdated` dep to this manager's `sessionLifecycleCallbacks`,
      // wrapped through the same `toPublicSession` conversion every other
      // broadcast in this file uses. Driven through the real shipping path
      // (activateEmbeddedAgentWorker -> EmbeddedAgentWorkerService.activate's
      // own success-path `deps.onSessionUpdated(session)` call, right before
      // its `logger.info(...'activated')` line) instead of reaching into
      // SessionManager's private `sessions` map / constructed
      // `embeddedAgentWorkerService.deps` -- no private-state cast needed
      // (Architect review, PR #1806).
      const STUB_DEF = {
        id: 'stub-def',
        name: 'Stub Model',
        engine: 'openai-api' as const,
        isBuiltIn: false,
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        createdBy: 'test-user-id',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      let resolveExited!: (code: number) => void;
      const exited = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });
      // Closes the streams too, not just `exited` -- deactivate's exit path
      // awaits `readStdout`/`readStderr` completing (they resolve only once
      // their stream closes), not merely `subprocess.exited` resolving.
      const simulateExit = (code: number) => {
        resolveExited(code);
        stdoutCtrl.close();
        stderrCtrl.close();
      };
      const subprocess: FakeSubprocess = { pid: 4242, exited, stdin, stdout, stderr, kill: () => {} };
      const fakeSpawnAsUserFn = mock(() => toSpawnAsUserResult({ subprocess, stdin }));

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === STUB_DEF.id ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', embeddedAgentId: STUB_DEF.id },
        { createdBy: 'test-user-id' },
      );
      const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(worker).not.toBeUndefined();

      // createSession triggers onSessionUpdated via its initial worker
      // creation; clear that incidental call before asserting on the
      // EmbeddedAgentWorkerService wiring under test.
      onSessionUpdated.mockClear();

      await manager.activateEmbeddedAgentWorker(session.id, worker!.id);

      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      expect(onSessionUpdated).toHaveBeenCalledWith(manager.getSession(session.id));

      // Teardown: deactivate rather than leaving the fake subprocess running
      // past the test (mirrors the "threads the spawnAsUserFn option
      // through" test's pattern above).
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
      simulateExit(0);
      await deactivatePromise;

      // Polarity measured: temporarily replacing session-manager.ts's
      // `onSessionUpdated: (session) => this.sessionLifecycleCallbacks
      // ?.onSessionUpdated?.(this.toPublicSession(session))` wiring with a
      // no-op made the `toHaveBeenCalledTimes(1)` assertion above fail with
      // 0 observed calls. Confirmed by running the mutation and reverting
      // it afterward.
    });

    it('wires EmbeddedAgentWorkerService.deliverWorkerNotification to tell a delegating parent when a child worker is interrupted mid-turn', async () => {
      // The real shipping path for EmbeddedAgentWorkerService's
      // `deliverWorkerNotification` dep is an interrupted turn: a child
      // worker that is mid-turn dies unexpectedly, and the session it was
      // delegated from (session.parentSessionId/parentWorkerId) gets told
      // via the SAME SessionManager.deliverWorkerNotification facade the
      // sibling test above exercises for onSessionUpdated. Driven through
      // the real shipping path (activate child -> sendEmbeddedAgentUserMessage
      // -> simulate a non-zero exit with no prior deactivate -> handleExit's
      // Site 1 -> notifyParentOfInterruptedTurn -> deps.deliverWorkerNotification
      // -> SessionManager.deliverWorkerNotification's embedded-agent branch,
      // which activates the dormant parent worker on delivery, R4) rather
      // than calling the private notifyParentOfInterruptedTurn directly.
      const STUB_DEF = {
        id: 'stub-def-interrupt',
        name: 'Stub Model',
        engine: 'openai-api' as const,
        isBuiltIn: false,
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        createdBy: 'test-user-id',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };

      function makeFakeSubprocess(pid: number) {
        let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
        let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
        const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
        let resolveExited!: (code: number) => void;
        const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
        let exitSimulated = false;
        const simulateExit = (code: number) => {
          if (exitSimulated) return;
          exitSimulated = true;
          resolveExited(code);
          stdoutCtrl.close();
          stderrCtrl.close();
        };
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
        const subprocess: FakeSubprocess = { pid, exited, stdin, stdout, stderr, kill: () => {} };
        return { subprocess, stdin, simulateExit };
      }

      // Mints a fresh fake subprocess per spawn call (same pattern as the
      // "embedded-agent workers (Issue #1519)" describe block's
      // createManagerWithFakeSpawn): the child worker's own activation is
      // spawn #1, and the dormant parent worker's activate-on-delivery (R4)
      // is spawn #2 -- both need independently controllable handles.
      const spawned: Array<ReturnType<typeof makeFakeSubprocess>> = [];
      const fakeSpawnAsUserFn = mock(() => {
        const next = makeFakeSubprocess(9000 + spawned.length);
        spawned.push(next);
        return toSpawnAsUserResult({ subprocess: next.subprocess, stdin: next.stdin });
      });

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === STUB_DEF.id ? STUB_DEF : undefined) },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        spawnAsUserFn: fakeSpawnAsUserFn,
      });

      // Parent session: an embedded-agent worker left DORMANT -- R4 means
      // the delivery seam activates it on delivery, so it does not need to
      // be pre-activated for this test.
      const parentSession = await manager.createSession(
        { type: 'quick', locationPath: '/test/parent', embeddedAgentId: STUB_DEF.id },
        { createdBy: 'test-user-id' },
      );
      const parentWorker = parentSession.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(parentWorker).not.toBeUndefined();

      // Child session delegated from the parent worker above.
      const childSession = await manager.createSession(
        {
          type: 'quick',
          locationPath: '/test/child',
          embeddedAgentId: STUB_DEF.id,
          parentSessionId: parentSession.id,
          parentWorkerId: parentWorker!.id,
        },
        { createdBy: 'test-user-id' },
      );
      const childWorker = childSession.workers.find((w: Worker) => w.type === 'embedded-agent');
      expect(childWorker).not.toBeUndefined();

      await manager.activateEmbeddedAgentWorker(childSession.id, childWorker!.id);
      expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);
      const child = spawned[0];

      // Put the child mid-turn: deliverUserTurn's admission section sets
      // `runtime.turnActive = true` synchronously, and it is never cleared
      // because no `state: 'idle'` (or any stdout at all) is ever simulated.
      const sendResult = await manager.sendEmbeddedAgentUserMessage(
        childSession.id,
        childWorker!.id,
        'do something that will never finish',
      );
      expect(sendResult.ok).toBe(true);

      // The child's subprocess dies mid-turn WITHOUT a prior
      // deactivateEmbeddedAgentWorker call, so handleExit's `reason` is
      // 'unexpected' (not 'managed'), and the mid-turn-exit notification
      // branch (Site 1) fires.
      child.simulateExit(1);

      // The notification travels through several awaits (session persist,
      // notifyParentOfInterruptedTurn, deliverWorkerNotification,
      // sendEmbeddedAgentSystemNotification's activate-on-delivery) after
      // the synchronous simulateExit call above, so poll for it to land.
      const start = Date.now();
      let parentHistoryData: string | null = null;
      for (;;) {
        const history = await manager.getWorkerOutputHistory(parentSession.id, parentWorker!.id, 0);
        if (history !== null && (history.data as string).includes('internal-worker-interrupted')) {
          parentHistoryData = history.data as string;
          break;
        }
        if (Date.now() - start > 1000) {
          throw new Error(
            'Timed out waiting for the interrupted-turn notification to reach the parent worker output',
          );
        }
        await new Promise((r) => setTimeout(r, 2));
      }

      const userMessageLine = parentHistoryData
        .split('\n')
        .filter((line: string) => line.length > 0)
        .map((line: string) => JSON.parse(line) as { type: string; text?: string; notification?: { kind: string } })
        .find((event) => event.notification?.kind === 'internal-worker-interrupted');
      expect(userMessageLine).toBeDefined();
      expect(userMessageLine!.type).toBe('user-message');

      // Confirms the parent worker really was activated on delivery (R4),
      // and gives us the handle needed to tear it down below.
      expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(2);
      const parent = spawned[1];

      // Teardown: deactivate the parent (activated via R4 above); the child
      // already exited.
      const deactivatePromise = manager.deactivateEmbeddedAgentWorker(parentSession.id, parentWorker!.id);
      parent.simulateExit(0);
      await deactivatePromise;

      // Polarity measured: temporarily commenting out session-manager.ts's
      // `deliverWorkerNotification: (s, w, p) => this.deliverWorkerNotification(s, w, p),`
      // wiring line (leaving EmbeddedAgentWorkerService's `deps.deliverWorkerNotification`
      // undefined at runtime) made the `userMessageLine` assertion above time
      // out -- `notifyParentOfInterruptedTurn`'s own try/catch swallows the
      // resulting `TypeError: this.deps.deliverWorkerNotification is not a
      // function`, logs a warning, and returns, so the parent worker was
      // never activated a second time and never received anything. Confirmed
      // by running the mutation and reverting it afterward.
    });

    it('should not call onSessionUpdated if session does not exist', async () => {
      const manager = await getSessionManager();

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      await manager.updateSessionMetadata('non-existent', { title: 'New Title' });

      expect(onSessionUpdated).not.toHaveBeenCalled();
    });

    it('should not call onSessionDeleted if session does not exist', async () => {
      const manager = await getSessionManager();

      const onSessionDeleted = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionDeleted });

      await manager.deleteSession('non-existent');

      expect(onSessionDeleted).not.toHaveBeenCalled();
    });

    it('should support partial callbacks (only onSessionCreated)', async () => {
      const manager = await getSessionManager();

      const onSessionCreated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionCreated });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Should not throw when deleting (onSessionDeleted is not set)
      const result = await manager.deleteSession(session.id);
      expect(result).toBe(true);
      expect(onSessionCreated).toHaveBeenCalledTimes(1);
    });

    it('should support all callbacks together', async () => {
      const manager = await getSessionManager();

      const onSessionCreated = mock(() => {});
      const onSessionUpdated = mock(() => {});
      const onSessionDeleted = mock(() => {});
      manager.setSessionLifecycleCallbacks({
        onSessionCreated,
        onSessionUpdated,
        onSessionDeleted,
      });

      // Create
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      expect(onSessionCreated).toHaveBeenCalledTimes(1);

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // updateSessionMetadata call under test.
      onSessionUpdated.mockClear();

      // Update
      await manager.updateSessionMetadata(session.id, { title: 'Updated' });
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);

      // Delete
      await manager.deleteSession(session.id);
      expect(onSessionDeleted).toHaveBeenCalledTimes(1);
    });
  });

  describe('getWorkerOutputBuffer', () => {
    it('should return empty string for non-existent session', async () => {
      const manager = await getSessionManager();

      const buffer = manager.getWorkerOutputBuffer('non-existent', 'worker-1');
      expect(buffer).toBe('');
    });

    it('should truncate buffer when exceeding max size', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Generate large output (> 100KB)
      const pty = ptyFactory.instances[0];
      const largeData = 'x'.repeat(60000);
      pty.simulateData(largeData);
      pty.simulateData(largeData);

      const buffer = manager.getWorkerOutputBuffer(session.id, workerId);
      expect(buffer!.length).toBeLessThanOrEqual(100000);
    });
  });

  describe('getWorkerEpoch', () => {
    it('returns null for a non-existent worker', async () => {
      const manager = await getSessionManager();
      expect(manager.getWorkerEpoch('non-existent', 'worker-1')).toBeNull();
    });

    it('returns a numeric generation epoch for a created agent worker', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const epoch = manager.getWorkerEpoch(session.id, agentWorker.id);
      expect(typeof epoch).toBe('number');
      expect(epoch).toBeGreaterThan(0);
    });
  });

  describe('getWorkerHistoryRange', () => {
    it('returns null for a non-existent worker', async () => {
      const manager = await getSessionManager();
      expect(await manager.getWorkerHistoryRange('non-existent', 'worker-1', 100)).toBeNull();
    });

    it('delegates and serves the trailing range for a created agent worker', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      ptyFactory.instances[0].simulateData('R'.repeat(150));

      const endOffset = await manager.getCurrentOutputOffset(session.id, agentWorker.id);
      const res = await manager.getWorkerHistoryRange(session.id, agentWorker.id, endOffset, 40);

      expect(res).not.toBeNull();
      expect(res!.endOffset).toBe(endOffset);
      expect(res!.data).toBe('R'.repeat(40));
      expect(res!.epoch).toBe(manager.getWorkerEpoch(session.id, agentWorker.id)!);
    });
  });

  describe('edge cases', () => {
    it('should handle empty input string', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Empty string should still be written
      const result = manager.writeWorkerInput(session.id, workerId, '');
      expect(result).toBe(true);
    });

    it('should handle binary data in output', async () => {
      const manager = await getSessionManager();

      const onData = mock(() => {});
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData,
        onExit: mock(() => {}),
      });

      // Simulate binary-like output with null bytes
      const pty = ptyFactory.instances[0];
      const binaryLike = 'Hello\x00World\x1b[0m';
      pty.simulateData(binaryLike);

      // onData is called with (data, offset) where offset is the cumulative byte offset
      expect(onData).toHaveBeenCalledWith(binaryLike, expect.any(Number), expect.any(Number));
      expect(manager.getWorkerOutputBuffer(session.id, workerId)).toBe(binaryLike);
    });

    it('should handle unicode output', async () => {
      const manager = await getSessionManager();

      const onData = mock(() => {});
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData,
        onExit: mock(() => {}),
      });

      const pty = ptyFactory.instances[0];
      const unicode = '日本語テスト 🎉 émoji';
      pty.simulateData(unicode);

      // onData is called with (data, offset) where offset is the cumulative byte offset
      expect(onData).toHaveBeenCalledWith(unicode, expect.any(Number), expect.any(Number));
      expect(manager.getWorkerOutputBuffer(session.id, workerId)).toBe(unicode);
    });

    it('should handle rapid consecutive outputs', async () => {
      const manager = await getSessionManager();

      const onData = mock(() => {});
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData,
        onExit: mock(() => {}),
      });

      const pty = ptyFactory.instances[0];

      // Rapid fire outputs
      for (let i = 0; i < 100; i++) {
        pty.simulateData(`line ${i}\n`);
      }

      expect(onData).toHaveBeenCalledTimes(100);
    });

    it('should handle session creation with path containing spaces', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/path/with spaces/project',
        agentId: 'claude-code',
      });

      expect(session.locationPath).toBe('/path/with spaces/project');
    });
  });

  describe('restoreWorker', () => {
    it('should return existing internal worker if it exists', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // PTY count before restore
      const ptyCountBefore = ptyFactory.instances.length;

      // Restore should return existing worker without creating new PTY
      const result = await manager.restoreWorker(session.id, workerId);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.worker.type).toBe('agent');
      }
      // No new PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
    });

    it('should auto-resume session and restore agent worker with new PTY on server restart', async () => {
      const manager = await getSessionManager();

      // Create session and get persisted data
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Get persisted session count before
      const savedDataBefore = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataBefore.length).toBe(1);

      // Simulate server restart: sessions are auto-resumed
      const manager2 = await simulateServerRestart();

      // Session IS in memory (auto-resumed)
      const resumedSession = manager2.getSession(session.id);
      expect(resumedSession).toBeDefined();

      const resumedAgent = resumedSession!.workers.find((w: Worker) => w.type === 'agent');
      expect(resumedAgent).toBeDefined();
      expect(resumedAgent!.id).toBe(workerId);

      // Persistence should be updated (not added as new entry)
      const savedDataAfter = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataAfter.length).toBe(1); // Still 1 session, not 2
    });

    it('should auto-resume session and restore terminal worker with new PTY on server restart', async () => {
      const manager = await getSessionManager();

      // Create session with terminal worker
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });
      const terminalWorkerId = terminalWorker!.id;

      // Simulate server restart: sessions are auto-resumed
      const manager2 = await simulateServerRestart();

      // Session IS in memory (auto-resumed)
      const resumedSession = manager2.getSession(session.id);
      expect(resumedSession).toBeDefined();

      const resumedTerminal = resumedSession!.workers.find((w: Worker) => w.id === terminalWorkerId);
      expect(resumedTerminal).toBeDefined();
      expect(resumedTerminal!.type).toBe('terminal');
    });

    it('should return error for git-diff worker (does not need PTY restoration)', async () => {
      const manager = await getSessionManager();

      // Use worktree session so it can be paused
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Explicitly create git-diff worker (createSession's git-diff is async and may not be ready)
      const gitDiffWorker = await manager.createWorker(session.id, {
        type: 'git-diff',
        name: 'Test Diff',
      });
      expect(gitDiffWorker).toBeDefined();

      // Pause the session explicitly (auto-resume won't restore it)
      await manager.pauseSession(session.id, 'user');

      // Simulate server restart
      const manager2 = await simulateServerRestart();

      // After server restart, explicitly paused session is NOT in memory.
      // restoreWorker returns SESSION_DELETED because the session is unavailable.
      const result = await manager2.restoreWorker(session.id, gitDiffWorker!.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('SESSION_DELETED');
      }
    });

    it('should return error for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = await manager.restoreWorker('non-existent', 'worker-1');
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('SESSION_DELETED');
      }
    });

    it('should return error if worker not found in persisted metadata', async () => {
      const manager = await getSessionManager();

      // Use worktree session so it can be paused
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Pause session explicitly so it won't be auto-resumed
      await manager.pauseSession(session.id, 'user');

      // Simulate server restart
      const manager2 = await simulateServerRestart();

      // After server restart, explicitly paused session is NOT in memory.
      // restoreWorker returns SESSION_DELETED because the session is unavailable.
      const result = await manager2.restoreWorker(session.id, 'non-existent-worker');
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('SESSION_DELETED');
      }
    });

    it('should create new PTY processes after server restart via auto-resume', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Record PTY count after initial session creation
      const ptyCountAfterCreate = ptyFactory.instances.length;
      expect(ptyCountAfterCreate).toBeGreaterThan(0);

      // Record PTY count before restart
      const ptyCountBeforeRestart = ptyFactory.instances.length;

      // Simulate server restart — sessions are auto-resumed with new PTYs
      const manager2 = await simulateServerRestart();

      // New PTY processes should have been created for the auto-resumed workers
      expect(ptyFactory.instances.length).toBeGreaterThan(ptyCountBeforeRestart);

      // The session should be active with workers (auto-resumed)
      const activeSession = manager2.getSession(session.id);
      expect(activeSession).toBeDefined();
      expect(activeSession!.workers.length).toBeGreaterThan(0);
    });

    it('should return all workers after auto-resuming on server restart', async () => {
      const manager = await getSessionManager();

      // Create session with agent worker
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorkerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;

      // Add terminal worker
      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });
      const terminalWorkerId = terminalWorker!.id;

      // Get actual worker count before restart
      const sessionBefore = manager.getSession(session.id);
      const workerCountBefore = sessionBefore!.workers.length;
      expect(workerCountBefore).toBeGreaterThanOrEqual(2); // At least agent + terminal

      // Simulate server restart (session is auto-resumed)
      const manager2 = await simulateServerRestart();

      // Session IS in memory (auto-resumed)
      const sessionAfterResume = manager2.getSession(session.id);
      expect(sessionAfterResume).toBeDefined();
      expect(sessionAfterResume?.workers.length).toBe(workerCountBefore);

      // Verify both agent and terminal workers are present
      const workerIds = sessionAfterResume?.workers.map((w: Worker) => w.id);
      expect(workerIds).toContain(agentWorkerId);
      expect(workerIds).toContain(terminalWorkerId);
    });
  });

  describe('restoreWorker - double-activation prevention (idempotency)', () => {
    it('should not create duplicate PTY when restoreWorker called on active worker', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // PTY count after initial creation
      const ptyCountAfterCreate = ptyFactory.instances.length;

      // Call restoreWorker on an already-active worker (PTY exists)
      const result = await manager.restoreWorker(session.id, workerId);

      // Should return the worker successfully
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.worker.type).toBe('agent');
      }

      // No new PTY should be created (idempotent behavior)
      expect(ptyFactory.instances.length).toBe(ptyCountAfterCreate);
    });

    it('should not increase PTY count when restoreWorker called multiple times', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // PTY count after initial creation
      const ptyCountAfterCreate = ptyFactory.instances.length;

      // Call restoreWorker multiple times (simulating concurrent WebSocket connections)
      await Promise.all([
        manager.restoreWorker(session.id, workerId),
        manager.restoreWorker(session.id, workerId),
        manager.restoreWorker(session.id, workerId),
      ]);

      // No new PTYs should be created (all calls should be idempotent)
      expect(ptyFactory.instances.length).toBe(ptyCountAfterCreate);
    });

    it('should not throw errors for concurrent restoreWorker calls on same worker', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Concurrent calls should not throw (idempotent behavior prevents resource leaks)
      await expect(Promise.all([
        manager.restoreWorker(session.id, workerId),
        manager.restoreWorker(session.id, workerId),
        manager.restoreWorker(session.id, workerId),
      ])).resolves.toBeDefined();
    });

    it('should be idempotent for terminal workers as well', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });
      expect(terminalWorker).not.toBeNull();

      // PTY count after terminal worker creation
      const ptyCountAfterCreate = ptyFactory.instances.length;

      // Call restoreWorker on an already-active terminal worker
      const result = await manager.restoreWorker(session.id, terminalWorker!.id);

      // Should return the worker successfully
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.worker.type).toBe('terminal');
      }

      // No new PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountAfterCreate);
    });
  });

  describe('resumeSession - path validation', () => {
    // Helper to get SessionManager with custom pathExists mock using factory pattern
    async function getSessionManagerWithPathExists(pathExistsFn: (path: string) => Promise<boolean>) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(), userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }), pathExists: pathExistsFn, agentManager, mcpTokenRegistry: new McpTokenRegistry(), repositoryLookup: defaultRepositoryLookup, repositoryEnvLookup: defaultRepositoryEnvLookup });
    }

    it('should refuse resumeSession when session path no longer exists', async () => {
      // First, create a session with a manager that says path exists
      const managerForCreate = await getSessionManager();

      const session = await managerForCreate.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Simulate server restart (session becomes paused)
      mockProcess.markDead(process.pid);

      // Create a new manager where pathExists always returns false
      // This simulates: path was deleted before the user tries to resume
      const mockPathNotFound = async (_path: string): Promise<boolean> => false;
      const managerAfterRestart = await getSessionManagerWithPathExists(mockPathNotFound);

      // PTY count before resume attempt
      const ptyCountBefore = ptyFactory.instances.length;

      // resumeSession is refused because the folder is missing
      await expect(managerAfterRestart.resumeSession(session.id)).rejects.toThrow(SessionFolderUnavailableError);

      // No new PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
    });

    it('should not create PTY when resumeSession fails due to missing path for session with terminal worker', async () => {
      // First, create a session with terminal worker
      const managerForCreate = await getSessionManager();

      const session = await managerForCreate.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      await managerForCreate.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });

      // Simulate server restart (session becomes paused)
      mockProcess.markDead(process.pid);

      // Create a new manager where pathExists always returns false
      const mockPathNotFound = async (_path: string): Promise<boolean> => false;
      const managerAfterRestart = await getSessionManagerWithPathExists(mockPathNotFound);

      // PTY count before resume attempt
      const ptyCountBefore = ptyFactory.instances.length;

      // resumeSession is refused because the folder is missing
      await expect(managerAfterRestart.resumeSession(session.id)).rejects.toThrow(SessionFolderUnavailableError);

      // No new PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
    });

    it('should auto-resume session when path still exists on server restart', async () => {
      // Create a session
      const managerForCreate = await getSessionManager();

      const session = await managerForCreate.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;

      // Simulate server restart (session becomes paused)
      mockProcess.markDead(process.pid);

      // Create a new manager where path validation succeeds — session is auto-resumed
      const mockPathStillExists = async (_path: string): Promise<boolean> => true;
      const managerAfterRestart = await getSessionManagerWithPathExists(mockPathStillExists);

      // Session should be auto-resumed and in memory
      const activeSession = managerAfterRestart.getSession(session.id);
      expect(activeSession).toBeDefined();

      const resumedAgent = activeSession!.workers.find((w: Worker) => w.id === workerId);
      expect(resumedAgent).toBeDefined();
      expect(resumedAgent!.type).toBe('agent');
    });
  });

  describe('restartAgentWorker', () => {
    it('should restart agent worker with same ID', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const originalWorkerId = agentWorker.id;

      const ptyCountBefore = ptyFactory.instances.length;

      const restarted = await manager.restartAgentWorker(session.id, originalWorkerId, 'fresh');

      expect(restarted).not.toBeNull();
      expect(restarted?.id).toBe(originalWorkerId);
      expect(restarted?.type).toBe('agent');
      // New PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 1);
      // Old PTY should be killed
      expect(ptyFactory.instances[0].killed).toBe(true);
    });

    it('should preserve createdAt for tab order', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const originalWorkerId = agentWorker.id;
      const originalCreatedAt = agentWorker.createdAt;

      // Wait a bit to ensure time passes
      await new Promise(resolve => setTimeout(resolve, 10));

      const restarted = await manager.restartAgentWorker(session.id, originalWorkerId, 'fresh');

      expect(restarted).not.toBeNull();
      // createdAt should be preserved (not updated to current time)
      expect(restarted?.createdAt).toBe(originalCreatedAt);
    });

    it('should preserve worker order after restart in multi-worker session', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      // createSession creates both agent and git-diff workers
      const agentWorkerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;

      // Add a terminal worker
      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });
      expect(terminalWorker).not.toBeNull();

      // Get worker order before restart (sorted by createdAt)
      const sessionBefore = manager.getSession(session.id)!;
      const workerOrderBefore = sessionBefore.workers.map((w: Worker) => w.id);
      // Session should have 3 workers: agent, git-diff, terminal
      expect(workerOrderBefore.length).toBe(3);
      expect(workerOrderBefore).toContain(agentWorkerId);
      expect(workerOrderBefore).toContain(terminalWorker!.id);

      // Restart agent worker
      await manager.restartAgentWorker(session.id, agentWorkerId, 'fresh');

      // Worker order should be preserved (sorted by createdAt)
      const sessionAfter = manager.getSession(session.id)!;
      const workerOrderAfter = sessionAfter.workers.map((w: Worker) => w.id);
      expect(workerOrderAfter).toEqual(workerOrderBefore);
    });

    it('should return null for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = await manager.restartAgentWorker('non-existent', 'worker-1', 'fresh');
      expect(result).toBeNull();
    });

    it('should return null for non-existent worker', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const result = await manager.restartAgentWorker(session.id, 'non-existent', 'fresh');
      expect(result).toBeNull();
    });

    it('should return null for non-agent worker', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const terminalWorker = await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });

      const result = await manager.restartAgentWorker(session.id, terminalWorker!.id, 'fresh');
      expect(result).toBeNull();
    });

    it('should restart with a different agent when agentId is provided', async () => {
      const manager = await getSessionManager();

      // Register a custom agent using the injected agentManager
      const customAgent = await agentManager.registerAgent({
        name: 'Custom Agent',
        commandTemplate: 'custom-agent',
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const originalAgentId = agentWorker.agentId;
      expect(originalAgentId).not.toBe(customAgent.id);

      const restarted = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', customAgent.id);

      expect(restarted).not.toBeNull();
      expect(restarted?.id).toBe(agentWorker.id);
      expect((restarted as AgentWorker | null)?.agentId).toBe(customAgent.id);
    });

    it('should update worker name when agent changes', async () => {
      const manager = await getSessionManager();

      // Register a custom agent using the injected agentManager
      const customAgent = await agentManager.registerAgent({
        name: 'Custom Agent',
        commandTemplate: 'custom-agent',
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const restarted = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', customAgent.id);

      expect(restarted).not.toBeNull();
      expect(restarted?.name).toBe('Custom Agent');
    });

    it('should keep same agent when agentId is not provided', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const originalAgentId = agentWorker.agentId;
      const originalName = agentWorker.name;

      const restarted = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh');

      expect(restarted).not.toBeNull();
      expect((restarted as AgentWorker | null)?.agentId).toBe(originalAgentId);
      expect(restarted?.name).toBe(originalName);
    });

    it('should return null for invalid agentId', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const result = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', 'non-existent-agent');
      expect(result).toBeNull();
    });

    it('should broadcast session-updated after agent switch', async () => {
      const manager = await getSessionManager();

      // Register a custom agent using the injected agentManager
      const customAgent = await agentManager.registerAgent({
        name: 'Custom Agent',
        commandTemplate: 'custom-agent',
      });

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // restartAgentWorker call under test.
      onSessionUpdated.mockClear();

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', customAgent.id);

      // One for the old terminal's managed stop, one for the agent switch.
      expect(onSessionUpdated).toHaveBeenCalledTimes(2);
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
        }),
      );
    });

    it('should not broadcast session-updated when restarting with same agent', async () => {
      const manager = await getSessionManager();

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // restartAgentWorker call under test.
      onSessionUpdated.mockClear();

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh');

      // Only the old terminal's managed stop: the restart itself broadcasts nothing for the same agent.
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    });

    it('should rename branch when branch parameter is provided for worktree session', async () => {
      const manager = await getSessionManager();

      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('old-branch'));

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'old-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const ptyCountBefore = ptyFactory.instances.length;

      const restarted = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'new-branch');

      expect(restarted).not.toBeNull();
      expect(restarted?.id).toBe(agentWorker.id);
      // Git operations should have been called
      // resolveSpawnUsername(session.createdBy) falls back to the server
      // process user here: this helper's SessionManager.create() has no
      // userRepository configured (see the R5 test's identical rationale
      // above in this file).
      expect(mockGit.getCurrentBranch).toHaveBeenCalledWith('/test/path', os.userInfo().username);
      expect(mockGit.renameBranch).toHaveBeenCalledWith('old-branch', 'new-branch', '/test/path', os.userInfo().username);
      // New PTY should be created
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 1);
      // worktreeId should be updated
      const updatedSession = manager.getSession(session.id);
      if (updatedSession?.type === 'worktree') {
        expect(updatedSession.worktreeId).toBe('new-branch');
      }
    });

    it('should not rename branch when branch matches current branch', async () => {
      const manager = await getSessionManager();

      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('same-branch'));

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'same-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'same-branch');

      // renameBranch should NOT be called when branch name matches
      expect(mockGit.renameBranch).not.toHaveBeenCalled();
    });

    it('should broadcast session-updated when branch is renamed', async () => {
      const manager = await getSessionManager();

      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('old-branch'));

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'old-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // restartAgentWorker call under test.
      onSessionUpdated.mockClear();

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'new-branch');

      // onSessionUpdated should be called for branch rename
      // The managed stop of the old terminal, then the restart's own.
      expect(onSessionUpdated).toHaveBeenCalledTimes(2);
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
        }),
      );
    });

    it('should ignore branch parameter for quick sessions', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Passing branch to a quick session should not cause errors
      const restarted = await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'new-branch');

      expect(restarted).not.toBeNull();
      // Git operations should NOT be called for quick sessions
      expect(mockGit.getCurrentBranch).not.toHaveBeenCalled();
      expect(mockGit.renameBranch).not.toHaveBeenCalled();
    });

    it('should sync worktreeId and broadcast when AI agent externally renamed the git branch', async () => {
      const manager = await getSessionManager();

      // Scenario: An AI agent (e.g. Claude Code) renamed the git branch from
      // 'stale-branch' to 'new-branch' during its session. The user then uses
      // RestartSession with branch='new-branch' to sync the session state.
      // The git branch already matches, so no git rename is needed,
      // but session.worktreeId must be updated from the stale value.
      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('new-branch'));

      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'stale-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // createSession triggers onSessionUpdated via its initial worker creation
      // (Issue #1586); clear those incidental calls before asserting on the
      // restartAgentWorker call under test.
      onSessionUpdated.mockClear();

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'new-branch');

      // renameBranch should NOT be called since git branch already matches
      expect(mockGit.renameBranch).not.toHaveBeenCalled();

      // worktreeId should be updated from 'stale-branch' to 'new-branch'
      const updatedSession = manager.getSession(session.id);
      expect(updatedSession?.type).toBe('worktree');
      if (updatedSession?.type === 'worktree') {
        expect(updatedSession.worktreeId).toBe('new-branch');
      }

      // onSessionUpdated should broadcast the updated worktreeId
      // The managed stop of the old terminal, then the restart's own.
      expect(onSessionUpdated).toHaveBeenCalledTimes(2);
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
          worktreeId: 'new-branch',
        }),
      );
    });

    it('should rename git branch and sync worktreeId when all three values differ', async () => {
      const manager = await getSessionManager();

      // Edge case: worktreeId='stale-branch', actual git branch='intermediate-branch',
      // requested='final-branch'. Both git rename AND worktreeId sync must happen.
      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('intermediate-branch'));

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'stale-branch',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      await manager.restartAgentWorker(session.id, agentWorker.id, 'fresh', undefined, 'final-branch');

      // renameBranch should be called to rename from the actual git branch to the requested name
      // (resolveSpawnUsername falls back to the server process user -- no
      // userRepository configured, same rationale as the R5 test above).
      expect(mockGit.renameBranch).toHaveBeenCalledWith('intermediate-branch', 'final-branch', '/test/path', os.userInfo().username);

      // worktreeId should be updated to the requested branch
      const updatedSession = manager.getSession(session.id);
      expect(updatedSession?.type).toBe('worktree');
      if (updatedSession?.type === 'worktree') {
        expect(updatedSession.worktreeId).toBe('final-branch');
      }
    });

    // Issue #1299 PR-2, T5c (Orchestrator-verified addendum to the T5/T5b
    // product-bug fix above): the model-override drop on the continue
    // template was PRE-EXISTING on this per-session caller
    // (RestartSessionDialog's "Continue (-c)" option calls
    // restartAgentWorker(..., 'continue') directly) -- #1299 only widened
    // its reach to Restart All. Both callers of continueTemplate are pinned
    // here, not only the new one. Polarity: with claude-code.ts's
    // continueTemplate change reverted to the plain 'claude -c' literal,
    // this assertion fails -- confirmed FAILS. Received `"claude -c\r"`
    // (no --model at all).
    //
    // Behavior this Issue changes: createSession mints a console-owned
    // conversation id on the worker's fresh creation activation, so this
    // 'continue' restart now resumes that exact id via --resume rather than
    // falling back to the directory-scoped bare -c.
    it("preserves the worker's model override on an explicit 'continue' restart", async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        model: 'claude-opus-4-6',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      await manager.restartAgentWorker(session.id, agentWorker.id, 'continue');

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      const written = newestPty!.writtenData.join('');
      expect(written).toContain("--model 'claude-opus-4-6'");
      expect(written).toContain('--resume');
      expect(written).not.toContain("'-c'");
    });
  });

  describe('restartAgentWorkerAsEmbedded: multi-user identity + restore-info (cross-type restart)', () => {
    const STUB_EMBEDDED_DEF = {
      id: 'cross-type-embedded-def',
      name: 'Cross-Type Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    /**
     * Fake spawnAsUser for the embedded-agent loop subprocess. Captures every
     * spawn's opts so a test can assert the resolved username `spawnAsUser`
     * was invoked with (R5's multi-user identity check), and captures stdin
     * writes so the init handshake (which carries the minted MCP token) can
     * be inspected without duplicating EmbeddedAgentWorkerService's own
     * mint/serialize logic. Mirrors this file's existing "MCP token registry
     * sharing (Phase 4)" test.
     */
    function makeFakeEmbeddedSpawn(): { fn: SpawnAsUserFn; captured: SpawnAsUserOpts[] } {
      const captured: SpawnAsUserOpts[] = [];
      const written: string[] = [];
      const stdin: FakeFileSink = {
        write: (chunk: string | Uint8Array) => {
          written.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          return 0;
        },
        end: () => 0,
        flush: () => 0,
      };
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
      void stdoutCtrl;
      void stderrCtrl;
      const exited = new Promise<number>(() => {});
      const subprocess: FakeSubprocess = { pid: 5150, exited, stdin, stdout, stderr, kill: () => {} };
      const fn: SpawnAsUserFn = (opts) => {
        captured.push(opts);
        return toSpawnAsUserResult({ subprocess, stdin });
      };
      return { fn, captured };
    }

    async function getSessionManagerWithEmbeddedAndSpawn(spawnFn: SpawnAsUserFn) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        spawnAsUserFn: spawnFn,
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === STUB_EMBEDDED_DEF.id ? STUB_EMBEDDED_DEF : undefined),
        },
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });
    }

    it('R5: activates the converted worker as the session-resolved spawn username', async () => {
      const spawn = makeFakeEmbeddedSpawn();
      const manager = await getSessionManagerWithEmbeddedAndSpawn(spawn.fn);

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const converted = await manager.restartAgentWorkerAsEmbedded(
        session.id, agentWorker.id, STUB_EMBEDDED_DEF.id
      );
      expect(converted).not.toBeNull();
      expect(converted?.type).toBe('embedded-agent');

      // resolveSpawnUsername(session.createdBy) resolves to the server
      // process user here: this helper's SessionManager.create() (mirroring
      // getSessionManagerWithEmbedded() elsewhere in this file) has no
      // userRepository configured, so resolveSpawnUsername's `createdBy`
      // lookup falls through to its os.userInfo() fallback regardless of
      // the session's createdBy value -- the point being verified is that
      // restartAgentWorkerAsEmbedded's activation goes through the SAME
      // resolution SessionManager.activateEmbeddedAgentWorker always uses
      // (EmbeddedAgentWorkerService.activate), not a special-cased identity.
      expect(spawn.captured.length).toBe(1);
      expect(spawn.captured[0]?.username).toBe(os.userInfo().username);
    });

    it('R5: converts+persists as a dormant worker when the session has no createdBy, and activation fails with the existing "no createdBy" error', async () => {
      const spawn = makeFakeEmbeddedSpawn();
      const manager = await getSessionManagerWithEmbeddedAndSpawn(spawn.fn);

      // No second arg -- createdBy left undefined.
      const session = await manager.createSession({
        type: 'quick', locationPath: '/test/path', agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      await expect(
        manager.restartAgentWorkerAsEmbedded(session.id, agentWorker.id, STUB_EMBEDDED_DEF.id)
      ).rejects.toThrow('has no createdBy, so an MCP caller identity cannot be minted');

      // Never reached spawnAsUser -- activation failed before spawning.
      expect(spawn.captured.length).toBe(0);

      // The worker is still persisted as a dormant embedded-agent worker
      // (converted, not reverted) despite the activation failure.
      const currentSession = manager.getSession(session.id)!;
      const convertedWorker = currentSession.workers.find((w: Worker) => w.id === agentWorker.id);
      expect(convertedWorker?.type).toBe('embedded-agent');
    });

    it('restore-info is null and no restore-failure marker is present after a first-ever activation on the converted worker', async () => {
      const spawn = makeFakeEmbeddedSpawn();
      const manager = await getSessionManagerWithEmbeddedAndSpawn(spawn.fn);

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'test-user-id' },
      );
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      const converted = await manager.restartAgentWorkerAsEmbedded(
        session.id, agentWorker.id, STUB_EMBEDDED_DEF.id
      );
      expect(converted).not.toBeNull();

      // getEmbeddedAgentRestoreInfo(workerId): first-ever activation, nothing
      // to report.
      const restoreInfo = manager.getEmbeddedAgentRestoreInfo(session.id, agentWorker.id);
      expect(restoreInfo).toBeNull();

      // The output file resetWorkerOutput truncated must be genuinely empty
      // before this activation, so no restore-failure marker of any kind can
      // appear in it.
      const history = await manager.getWorkerOutputHistory(session.id, agentWorker.id);
      expect(history?.data ?? '').not.toContain('restore-failure');
    });
  });

  describe('updateSessionMetadata - title-only update on paused session', () => {
    it('should persist title change for inactive session without affecting worktreeId', async () => {
      const manager = await getSessionManager();

      // Create a worktree session and pause it
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await manager.pauseSession(session.id, 'user');

      // Confirm session is no longer in memory
      expect(manager.getSession(session.id)).toBeUndefined();

      // Update only the title (no branch change)
      const result = await manager.updateSessionMetadata(session.id, { title: 'New Title' });

      expect(result.success).toBe(true);
      expect(result.title).toBe('New Title');

      // Verify the persisted metadata reflects the title change
      const persisted = await manager.getSessionMetadata(session.id);
      expect(persisted).not.toBeNull();
      expect(persisted!.title).toBe('New Title');

      // Verify the worktreeId was NOT changed (preserves original value)
      expect(persisted!.type).toBe('worktree');
      if (persisted!.type === 'worktree') {
        expect(persisted!.worktreeId).toBe('feature-branch');
      }
    });
  });

  describe('syncBranchFromGit', () => {
    it('should update worktreeId without calling gitRenameBranch', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'old-branch',
        agentId: 'claude-code',
      });

      mockGit.renameBranch.mockReset();

      const result = await manager.syncBranchFromGit(session.id, 'new-branch');

      expect(result.success).toBe(true);
      expect(result.branch).toBe('new-branch');

      // Verify worktreeId was updated
      const updated = manager.getSession(session.id);
      expect(updated).toBeDefined();
      if (updated?.type === 'worktree') {
        expect(updated.worktreeId).toBe('new-branch');
      }

      // gitRenameBranch should NOT have been called
      expect(mockGit.renameBranch).not.toHaveBeenCalled();
    });

    it('should broadcast session update via lifecycle callback', async () => {
      const manager = await getSessionManager();
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'old-branch',
        agentId: 'claude-code',
      });

      // Reset to only count the syncBranchFromGit call
      onSessionUpdated.mockReset();

      await manager.syncBranchFromGit(session.id, 'new-branch');

      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    });
  });

  describe('setBranchWatcherCallbacks', () => {
    it('should call startWatching when worktree session is created', async () => {
      const manager = await getSessionManager();
      const startWatching = mock(async (_sid: string, _path: string, _branch: string) => {});
      const stopWatching = mock((_sid: string) => {});
      await manager.setBranchWatcherCallbacks({ startWatching, stopWatching });

      await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      });

      expect(startWatching).toHaveBeenCalledTimes(1);
      expect(startWatching.mock.calls[0][1]).toBe('/test/path');
      expect(startWatching.mock.calls[0][2]).toBe('main');
    });

    it('should not call startWatching for quick sessions', async () => {
      const manager = await getSessionManager();
      const startWatching = mock(async (_sid: string, _path: string, _branch: string) => {});
      const stopWatching = mock((_sid: string) => {});
      await manager.setBranchWatcherCallbacks({ startWatching, stopWatching });

      await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      expect(startWatching).not.toHaveBeenCalled();
    });
  });

  describe('pauseSession', () => {
    it('should call notifySessionPaused before killing PTY workers', async () => {
      const manager = await getSessionManager();

      const callOrder: string[] = [];

      // Set WebSocket callbacks with spy on notifySessionPaused
      const notifySessionPaused = mock((_sessionId: string) => {
        callOrder.push('notifySessionPaused');
      });
      manager.setWebSocketCallbacks({
        notifySessionDeleted: mock(() => {}),
        notifySessionPaused,
        broadcastToApp: mock(() => {}),
        stopWorkerWatching: mock(() => {}),
      });

      // Create worktree session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Track when PTY is killed to verify call order
      const ptyIndex = ptyFactory.instances.length - 1;
      const originalKill = ptyFactory.instances[ptyIndex].kill.bind(ptyFactory.instances[ptyIndex]);
      ptyFactory.instances[ptyIndex].kill = (...args: Parameters<typeof originalKill>) => {
        callOrder.push('ptyKill');
        return originalKill(...args);
      };

      await manager.pauseSession(session.id, 'user');

      // Verify notifySessionPaused was called
      expect(notifySessionPaused).toHaveBeenCalledTimes(1);
      expect(notifySessionPaused).toHaveBeenCalledWith(session.id);

      // Verify notifySessionPaused was called BEFORE PTY kill
      expect(callOrder.indexOf('notifySessionPaused')).toBeLessThan(callOrder.indexOf('ptyKill'));
    });

    it('should return false for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = await manager.pauseSession('non-existent', 'user');
      expect(result.paused).toBe(false);
    });

    it('should return false for quick session (quick sessions cannot be paused)', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const result = await manager.pauseSession(session.id, 'user');
      expect(result.paused).toBe(false);

      // Session should still be in memory
      expect(manager.getSession(session.id)).toBeDefined();
    });

    it('should not change session state when pause fails for quick session', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const result = await manager.pauseSession(session.id, 'user');
      expect(result.paused).toBe(false);

      // Verify session exists and remains active
      const retrievedSession = manager.getSession(session.id);
      expect(retrievedSession).toBeDefined();
      expect(retrievedSession?.status).toBe('active');
    });

    it('should return false when pausing an already paused session (not in memory)', async () => {
      const manager = await getSessionManager();

      // Create and pause a worktree session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // First pause should succeed
      const firstPauseResult = await manager.pauseSession(session.id, 'user');
      expect(firstPauseResult.paused).toBe(true);
      expect(manager.getSession(session.id)).toBeUndefined();

      // Second pause should return false (session is not in memory)
      const secondPauseResult = await manager.pauseSession(session.id, 'user');
      expect(secondPauseResult.paused).toBe(false);
    });

    it('should pause session with git-diff worker', async () => {
      const manager = await getSessionManager();

      // Create worktree session (automatically includes git-diff worker)
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Verify git-diff worker exists
      const gitDiffWorker = session.workers.find((w: Worker) => w.type === 'git-diff');
      expect(gitDiffWorker).toBeDefined();

      // Pause should succeed
      const result = await manager.pauseSession(session.id, 'user');
      expect(result.paused).toBe(true);

      // Session should be removed from memory
      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('should kill workers and remove from memory for worktree session', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Verify session is in memory
      expect(manager.getSession(session.id)).toBeDefined();

      // Get PTY index before pausing
      const ptyIndex = ptyFactory.instances.length - 1;
      expect(ptyFactory.instances[ptyIndex].killed).toBe(false);

      const result = await manager.pauseSession(session.id, 'user');

      expect(result.paused).toBe(true);
      // Session should be removed from memory
      expect(manager.getSession(session.id)).toBeUndefined();
      // PTY should be killed
      expect(ptyFactory.instances[ptyIndex].killed).toBe(true);
    });

    it('should update serverPid to null in persistence', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Verify serverPid is set before pausing
      const savedDataBefore = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataBefore[0].serverPid).toBeDefined();

      await manager.pauseSession(session.id, 'user');

      // serverPid should be null after pausing
      const savedDataAfter = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataAfter[0].serverPid).toBeNull();
    });

    it('should call onSessionPaused callback', async () => {
      const manager = await getSessionManager();

      const onSessionPaused = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionPaused });

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.pauseSession(session.id, 'user');

      expect(onSessionPaused).toHaveBeenCalledTimes(1);
      expect(onSessionPaused).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
          activationState: 'hibernated',
        })
      );
    });

    it('should persist all worker entries with pid: null after pausing', async () => {
      const manager = await getSessionManager();

      // Create worktree session with agent worker (auto-created) and add a terminal worker
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.createWorker(session.id, {
        type: 'terminal',
        name: 'Shell',
      });

      // Verify workers have non-null PIDs before pausing
      const savedDataBefore = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      const ptyWorkersBefore = savedDataBefore[0].workers.filter(
        (w: PersistedWorker) => w.type === 'agent' || w.type === 'terminal'
      );
      expect(ptyWorkersBefore.length).toBeGreaterThanOrEqual(2);
      for (const w of ptyWorkersBefore) {
        expect(w.pid).not.toBeNull();
      }

      await manager.pauseSession(session.id, 'user');

      // After pausing, all worker entries should have pid: null
      const savedDataAfter = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      const allWorkers = savedDataAfter[0].workers as PersistedWorker[];
      for (const worker of allWorkers) {
        if (worker.type === 'agent' || worker.type === 'terminal') {
          expect(worker.pid).toBeNull();
        }
      }
    });
  });

  describe('forceDeleteSession', () => {
    it('should delete an in-memory session (delegates to deleteSession)', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Session is in memory
      expect(manager.getSession(session.id)).toBeDefined();

      const result = await manager.forceDeleteSession(session.id);

      expect(result).toBe(true);
      // Session should be removed from memory
      expect(manager.getSession(session.id)).toBeUndefined();
      // PTY should be killed
      expect(ptyFactory.instances[0].killed).toBe(true);
    });

    it('should delete a persistence-only session and enqueue CLEANUP_SESSION_OUTPUTS job', async () => {
      const manager = await getSessionManager();

      // Create and pause a worktree session so it only exists in persistence
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await manager.pauseSession(session.id, 'user');

      // Session is not in memory but exists in persistence
      expect(manager.getSession(session.id)).toBeUndefined();
      const metadataBefore = await manager.getSessionMetadata(session.id);
      expect(metadataBefore).not.toBeNull();

      const onSessionDeleted = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionDeleted });

      const result = await manager.forceDeleteSession(session.id);

      expect(result).toBe(true);
      // Session should be removed from persistence
      const metadataAfter = await manager.getSessionMetadata(session.id);
      expect(metadataAfter).toBeNull();
      // onSessionDeleted should be called
      expect(onSessionDeleted).toHaveBeenCalledTimes(1);
      expect(onSessionDeleted).toHaveBeenCalledWith(session.id);
      // CLEANUP_SESSION_OUTPUTS job should be enqueued
      const jobs = await testJobQueue!.getJobs({ type: JOB_TYPES.CLEANUP_SESSION_OUTPUTS });
      expect(jobs.length).toBeGreaterThanOrEqual(1);
      const cleanupJob = jobs.find(j => JSON.parse(j.payload).sessionId === session.id);
      expect(cleanupJob).toBeDefined();
    });

    it('should return false when session does not exist anywhere', async () => {
      const manager = await getSessionManager();

      const result = await manager.forceDeleteSession('non-existent-id');

      expect(result).toBe(false);
    });

    it('should delete persistence-only session without error when jobQueue is null', async () => {
      // Create a manager WITH jobQueue first, so we can create and pause a session
      const managerWithQueue = await getSessionManager();

      const session = await managerWithQueue.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      await managerWithQueue.pauseSession(session.id, 'user');

      // Create a new manager WITHOUT jobQueue, sharing the same database
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const managerWithoutQueue = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: null,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      // Verify session exists in persistence
      const metadataBefore = await managerWithoutQueue.getSessionMetadata(session.id);
      expect(metadataBefore).not.toBeNull();

      // forceDeleteSession should succeed even without jobQueue
      const result = await managerWithoutQueue.forceDeleteSession(session.id);

      expect(result).toBe(true);
      // Session should be removed from persistence
      const metadataAfter = await managerWithoutQueue.getSessionMetadata(session.id);
      expect(metadataAfter).toBeNull();
    });
  });

  describe('pause and resume commands', () => {
    // The display name deliberately differs from basename(path): `{{REPO}}` must
    // resolve to the directory name ('repo'), never the editable display label.
    const baseInfo = { name: 'Renamed Display Label', path: '/test/repo' };
    const hookVars = { worktreeNum: 5, branch: 'main', repo: 'repo' };

    async function setup(options: {
      info?: () => import('../repository-lookup-types.js').RepositoryInfo | undefined;
      executeHookCommand?: ReturnType<typeof mock>;
    }) {
      const manager = await getSessionManager({
        repositoryEnvLookup: makeRepositoryEnvLookup({
          mapping: () => options.info?.() ?? undefined,
          getWorktreeIndexNumber: async () => 5,
        }),
        ...(options.executeHookCommand ? { executeHookCommand: options.executeHookCommand } : {}),
      });
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      return { manager, session };
    }

    it('pause runs the configured command with resolved variables, the spawn user and the time box', async () => {
      const executeHookCommand = mock(
        async (_cmd: string, _cwd: string, _vars: unknown, _context: CallerCommandContext, _username?: string | null, _timeoutMs?: number) => ({
          success: true,
          output: 'stopped\n',
        }),
      );
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, pauseCommand: 'docker compose stop' }),
        executeHookCommand,
      });

      const result = await manager.pauseSession(session.id, 'user');

      expect(result).toEqual({ paused: true, pauseCommandResult: { success: true, output: 'stopped\n' } });
      expect(executeHookCommand).toHaveBeenCalledTimes(1);
      expect(executeHookCommand).toHaveBeenCalledWith(
        'docker compose stop',
        '/test/path',
        hookVars,
        await hookCallerContextFromOriginSession(null, os.userInfo().username, '/test/path'),
        os.userInfo().username,
        serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS,
      );
      // CodeRabbit follow-up (Issue #2356): the assertion above computes its
      // own "expected" context by calling the exact production function
      // under test, so it only proves argument WIRING, not that the policy
      // resolution itself produced the right value. This literal (matching
      // the empty memfs fixture `beforeEach` seeds -- no settings.json
      // planted) is the same pattern as "a deny rule resolved for the pause
      // hook..." below, applied to the no-deny-rule case.
      const calledContext = executeHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: [], allow: [], ask: [] });
    });

    // Issue #2333 (Architect correction): the pause/resume caller's own
    // session id, when known, threads into the hook-command context as
    // `originSessionId` rather than the unattributed placeholder.
    it('pause threads the calling session id into the hook context when provided', async () => {
      const executeHookCommand = mock(
        async (_cmd: string, _cwd: string, _vars: unknown, _context: CallerCommandContext, _username?: string | null, _timeoutMs?: number) => ({
          success: true,
          output: 'stopped\n',
        }),
      );
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, pauseCommand: 'docker compose stop' }),
        executeHookCommand,
      });

      await manager.pauseSession(session.id, 'user', 'caller-session-1');

      expect(executeHookCommand).toHaveBeenCalledWith(
        'docker compose stop',
        '/test/path',
        hookVars,
        await hookCallerContextFromOriginSession('caller-session-1', os.userInfo().username, '/test/path'),
        os.userInfo().username,
        serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS,
      );
      // See the literal-bashRules note on the sibling test above.
      const calledContext = executeHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: [], allow: [], ask: [] });
    });

    it('resume runs the configured resume command and returns its result with the session', async () => {
      const executeHookCommand = mock(async (..._args: unknown[]) => ({ success: false, error: 'not started' }));
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, resumeCommand: 'docker compose start' }),
        executeHookCommand,
      });
      await manager.pauseSession(session.id, 'user');
      expect(executeHookCommand).not.toHaveBeenCalled();

      const resumed = await manager.resumeSession(session.id);

      expect(resumed?.session.id).toBe(session.id);
      expect(resumed?.resumeCommandResult).toEqual({ success: false, error: 'not started' });
      expect(executeHookCommand).toHaveBeenCalledTimes(1);
      expect(executeHookCommand.mock.calls[0]).toEqual([
        'docker compose start',
        '/test/path',
        hookVars,
        await hookCallerContextFromOriginSession(null, os.userInfo().username, '/test/path'),
        os.userInfo().username,
        serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS,
      ]);
      // See the literal-bashRules note on the pause tests above.
      const calledContext = executeHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: [], allow: [], ask: [] });
    });

    it('resume threads the calling session id into the hook context when provided', async () => {
      const executeHookCommand = mock(async (..._args: unknown[]) => ({ success: true }));
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, resumeCommand: 'docker compose start' }),
        executeHookCommand,
      });
      await manager.pauseSession(session.id, 'user');
      executeHookCommand.mockClear();

      await manager.resumeSession(session.id, 'caller-session-2');

      expect(executeHookCommand.mock.calls[0]).toEqual([
        'docker compose start',
        '/test/path',
        hookVars,
        await hookCallerContextFromOriginSession('caller-session-2', os.userInfo().username, '/test/path'),
        os.userInfo().username,
        serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS,
      ]);
      // See the literal-bashRules note on the pause tests above.
      const calledContext = executeHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: [], allow: [], ask: [] });
    });

    // Issue #2356: a deny rule resolved from the pause hook's worktree
    // settings.json surfaces a refusal through the hook result, without
    // blocking the pause itself. The real gate lives inside
    // `runCallerHookCommand` (exercised directly in
    // `caller-command-execution.test.ts`); this test proves (a) the
    // resolved context genuinely carries the deny rule, and (b) a hook
    // refusal never fails the surrounding pause.
    it('a deny rule resolved for the pause hook surfaces a refusal without blocking the pause', async () => {
      setupMemfs({
        [`${TEST_CONFIG_DIR}/.keep`]: '',
        '/test/path/.claude/settings.json': JSON.stringify({
          permissions: { deny: ['Bash(docker compose stop)'] },
        }),
      });
      const executeHookCommand = mock(async (_cmd: string, _cwd: string, _vars: unknown, context: CallerCommandContext) => {
        try {
          assertBashPermissionAllowed('docker compose stop', context);
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
        return { success: true, output: 'stopped\n' };
      });
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, pauseCommand: 'docker compose stop' }),
        executeHookCommand,
      });

      const result = await manager.pauseSession(session.id, 'user');

      expect(result.paused).toBe(true);
      expect(result.pauseCommandResult).toEqual({
        success: false,
        error: expect.stringContaining("Blocked by this agent's Bash permission rule"),
      });
      const calledContext = executeHookCommand.mock.calls[0]![3] as CallerCommandContext;
      expect(calledContext.bashRules).toEqual({ deny: ['docker compose stop'], ask: [], allow: [] });
    });

    it('runs nothing when the command is absent, blank, or the repository is unknown', async () => {
      for (const info of [
        () => baseInfo,
        () => ({ ...baseInfo, pauseCommand: null }),
        () => ({ ...baseInfo, pauseCommand: '   ' }),
        () => undefined,
      ]) {
        let known = true;
        const executeHookCommand = mock(async () => ({ success: true }));
        const { manager, session } = await setup({
          info: () => (known ? baseInfo : info()),
          executeHookCommand,
        });
        known = false;

        const result = await manager.pauseSession(session.id, 'user');

        expect(result).toEqual({ paused: true });
        expect(executeHookCommand).not.toHaveBeenCalled();
      }
    });

    it('pause completes with a failed result when the command runner throws', async () => {
      const executeHookCommand = mock(async () => {
        throw new Error('runner down');
      });
      const { manager, session } = await setup({
        info: () => ({ ...baseInfo, pauseCommand: 'x' }),
        executeHookCommand,
      });

      const result = await manager.pauseSession(session.id, 'user');

      expect(result).toEqual({ paused: true, pauseCommandResult: { success: false, error: 'runner down' } });
      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('runs nothing when no command runner is supplied', async () => {
      const { manager, session } = await setup({ info: () => ({ ...baseInfo, pauseCommand: 'x' }) });

      expect(await manager.pauseSession(session.id, 'user')).toEqual({ paused: true });
    });
  });

  describe('resumeSession', () => {
    it('should return existing session if already active', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // PTY count before resume attempt
      const ptyCountBefore = ptyFactory.instances.length;

      const result = await manager.resumeSession(session.id);

      expect(result).not.toBeNull();
      expect(result?.session.id).toBe(session.id);
      // No new PTY should be created since session is already active
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
    });

    it('should return null for non-existent session', async () => {
      const manager = await getSessionManager();

      const result = await manager.resumeSession('non-existent');
      expect(result).toBeNull();
    });

    it('should load and restore paused session', async () => {
      const manager = await getSessionManager();

      // Create and pause a session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const sessionId = session.id;
      const agentWorkerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;

      await manager.pauseSession(sessionId, 'user');

      // Verify session is not in memory
      expect(manager.getSession(sessionId)).toBeUndefined();

      // PTY count before resume
      const ptyCountBefore = ptyFactory.instances.length;

      // Resume the session
      const resumed = await manager.resumeSession(sessionId);

      expect(resumed).not.toBeNull();
      expect(resumed?.session.id).toBe(sessionId);
      expect(resumed?.session.type).toBe('worktree');

      // Session should be back in memory
      expect(manager.getSession(sessionId)).toBeDefined();

      // New PTY should be created for the agent worker
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 1);

      // Workers should be restored
      expect(resumed?.session.workers.length).toBeGreaterThan(0);
      expect(resumed?.session.workers.some((w: Worker) => w.id === agentWorkerId)).toBe(true);
    });

    it('appends the real restore-boundary marker to a revived agent worker\'s output buffer (DI-seam proof for appendRestoreBoundaryMarker wiring)', async () => {
      // Proves SessionManager's real wiring (the appendRestoreBoundaryMarker
      // dep passed to SessionPauseResumeService, session-manager.ts)
      // actually reaches the real WorkerManager.appendRestoreBoundaryMarker
      // end-to-end via SessionPauseResumeService's revival path -- the
      // exhaustive eligibility/ordering coverage lives in
      // session-pause-resume-service.test.ts against a mocked dep; this
      // test is the DI-seam proof that the real wiring is not mis-plumbed,
      // mirroring the "auto-activates a revived embedded-agent worker" test
      // in the embedded-agent worker facade describe block above.
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const agentWorkerId = session.workers.find((w: Worker) => w.type === 'agent')!.id;

      await manager.pauseSession(session.id, 'user');
      expect(manager.getSession(session.id)).toBeUndefined();

      await manager.resumeSession(session.id);

      expect(manager.getWorkerOutputBuffer(session.id, agentWorkerId)).toContain(
        'restored after server restart',
      );
    });

    it('should update serverPid to process.pid in persistence', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.pauseSession(session.id, 'user');

      // Verify serverPid is null after pausing
      const savedDataBefore = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataBefore[0].serverPid).toBeNull();

      await manager.resumeSession(session.id);

      // serverPid should be set to current process.pid after resuming
      const savedDataAfter = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataAfter[0].serverPid).toBe(process.pid);
    });

    it('should spawn workers with continueConversation: true', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.pauseSession(session.id, 'user');

      // Resume and verify PTY was spawned
      const resumed = await manager.resumeSession(session.id);
      expect(resumed).not.toBeNull();

      // The new PTY should have been created (meaning continueConversation was passed)
      // We can verify this by checking that a new PTY instance exists
      const lastPty = ptyFactory.instances[ptyFactory.instances.length - 1];
      expect(lastPty).toBeDefined();
      expect(lastPty.killed).toBe(false);
    });

    it('should call onSessionResumed callback', async () => {
      const manager = await getSessionManager();

      const onSessionResumed = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionResumed });

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.pauseSession(session.id, 'user');
      await manager.resumeSession(session.id);

      expect(onSessionResumed).toHaveBeenCalledTimes(1);
      expect(onSessionResumed).toHaveBeenCalledWith(
        expect.objectContaining({
          id: session.id,
          type: 'worktree',
        }),
        expect.any(Array) // activityStates
      );
    });

    it('should refuse to resume if session path no longer exists', async () => {
      // First create a session with normal pathExists
      const managerForCreate = await getSessionManager();

      const session = await managerForCreate.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await managerForCreate.pauseSession(session.id, 'user');

      // Create new manager with pathExists that returns true during initialization
      // but false during resumeSession (simulating path deleted after init)
      let initComplete = false;
      const pathExistsOnlyDuringInit = async (_path: string): Promise<boolean> => {
        if (!initComplete) {
          return true; // Return true during initialization
        }
        return false; // Return false for subsequent calls (resumeSession)
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const managerWithMissingPath = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: pathExistsOnlyDuringInit,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      // Mark initialization as complete so subsequent pathExists calls return false
      initComplete = true;

      await expect(managerWithMissingPath.resumeSession(session.id)).rejects.toThrow(SessionFolderUnavailableError);
    });

    it('should restore paused state in DB if PTY activation fails', async () => {
      const manager = await getSessionManager();

      // Create and pause a worktree session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const sessionId = session.id;

      await manager.pauseSession(sessionId, 'user');

      // Verify session is paused in persistence (serverPid is null)
      const savedDataBeforeResume = JSON.parse(fs.readFileSync(`${TEST_CONFIG_DIR}/sessions.json`, 'utf-8'));
      expect(savedDataBeforeResume[0].serverPid).toBeNull();
      expect(savedDataBeforeResume[0].pausedAt).toBeDefined();

      // Create a new manager with a PTY provider that throws on spawn
      // This simulates PTY activation failure during resume
      const failingPtyProvider: PtyProvider = {
        spawn: (_command: string, _args: string[], _options: PtySpawnOptions) => {
          throw new Error('PTY spawn failed');
        },
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const managerWithFailingPty = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(failingPtyProvider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
      });

      // Resume should fail because PTY activation throws
      await expect(managerWithFailingPty.resumeSession(sessionId)).rejects.toMatchObject({ code: 'session_start_failed' });

      // Session should NOT be in memory
      expect(managerWithFailingPty.getSession(sessionId)).toBeUndefined();

      // DB should be restored to paused state (serverPid cleared, pausedAt set)
      // The session should still be findable as "paused" for future resume attempts
      const pausedSessions = await managerWithFailingPty.getAllPausedSessions();
      const failedSession = pausedSessions.find((s: Session) => s.id === sessionId);
      expect(failedSession).toBeDefined();
      expect(failedSession?.pausedAt).toBeDefined();
    });

    it('should prevent concurrent resume attempts for the same session', async () => {
      const manager = await getSessionManager();

      // Create and pause a worktree session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const sessionId = session.id;

      await manager.pauseSession(sessionId, 'user');

      // PTY count before resume
      const ptyCountBefore = ptyFactory.instances.length;

      // Call resumeSession concurrently - both should not cause orphan PTYs
      const results = await Promise.allSettled([
        manager.resumeSession(sessionId),
        manager.resumeSession(sessionId),
      ]);

      // One should succeed and the other is rejected by the guard
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'session_busy' } });

      // Session should be in memory exactly once
      expect(manager.getSession(sessionId)).toBeDefined();

      // Only one set of PTYs should have been created (not two)
      // Each resume creates 1 PTY for the agent worker
      const ptysCreated = ptyFactory.instances.length - ptyCountBefore;
      expect(ptysCreated).toBe(1);
    });
  });

  describe('getAllPausedSessions', () => {
    it('should return paused sessions with pausedAt timestamp', async () => {
      const manager = await getSessionManager();

      // Create and pause a worktree session
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      await manager.pauseSession(session.id, 'user');

      // Get paused sessions
      const pausedSessions = await manager.getAllPausedSessions();

      expect(pausedSessions.length).toBe(1);
      expect(pausedSessions[0].id).toBe(session.id);
      expect(pausedSessions[0].pausedAt).toBeDefined();
      expect(pausedSessions[0].activationState).toBe('hibernated');
    });

    it('should not set pausedAt on active in-memory sessions', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });

      // Active sessions via getAllSessions should not have pausedAt set
      const allSessions: Session[] = manager.getAllSessions();
      const activeSession = allSessions.find((s) => s.id === session.id);
      expect(activeSession).toBeDefined();
      expect(activeSession?.pausedAt).toBeUndefined();
    });

    it('should preserve parent fields on paused sessions', async () => {
      const manager = await getSessionManager();

      // Create a worktree session with parent fields and pause it
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
        parentSessionId: 'parent-sess-paused',
        parentWorkerId: 'parent-wkr-paused',
      });

      await manager.pauseSession(session.id, 'user');

      // Get paused sessions and verify parent fields are preserved
      const pausedSessions = await manager.getAllPausedSessions();

      expect(pausedSessions.length).toBe(1);
      expect(pausedSessions[0].parentSessionId).toBe('parent-sess-paused');
      expect(pausedSessions[0].parentWorkerId).toBe('parent-wkr-paused');
    });

    it('skips one malformed paused row (unknown worker type), returns the valid ones and warns, without throwing', async () => {
      const manager = await getSessionManager();
      const ids: string[] = [];
      for (const worktreeId of ['branch-a', 'branch-b', 'branch-c']) {
        const s = await manager.createSession({
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId,
          agentId: 'claude-code',
        });
        await manager.pauseSession(s.id, 'user');
        ids.push(s.id);
      }

      const repo = manager.getSessionRepository();
      const realRows = await repo.findPaused();
      expect(realRows.length).toBe(3);
      // Corrupt the middle row: persistedToPublicSession throws on an unknown worker type.
      const malformedId = ids[1];
      const corrupted = realRows.map((row) =>
        row.id === malformedId
          ? { ...row, workers: [{ id: 'bad-worker', type: 'bogus-type', name: 'x', createdAt: '2024-01-01T00:00:00.000Z' }] }
          : row
      ) as typeof realRows;
      const findPausedSpy = spyOn(repo, 'findPaused').mockResolvedValue(corrupted);
      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        const paused = await manager.getAllPausedSessions();
        expect(paused.map((s) => s.id).sort()).toEqual([ids[0], ids[2]].sort());
        const skipWarns = warnSpy.mock.calls.filter((c) => c.some((a) => a === 'Skipping malformed paused session'));
        expect(skipWarns).toHaveLength(1);
        expect(JSON.stringify(skipWarns[0][0])).toContain(malformedId);
        expect(JSON.stringify(skipWarns[0][0])).not.toContain(ids[0]);
        expect(JSON.stringify(skipWarns[0][0])).not.toContain(ids[2]);
      } finally {
        warnSpy.mockRestore();
        findPausedSpy.mockRestore();
      }
    });

    it('a username-priming failure does not drop paused sessions: all are returned and one warn is logged', async () => {
      // Persist two paused sessions that carry createdBy through a manager
      // with no username lookup, then read them through a second manager that
      // shares the repository and uses the REAL UsernameLookupService whose
      // user repository rejects: the rejection travels findById -> prime ->
      // primeMany -> the try/catch in getAllPausedSessions.
      const sessionRepository = await createTestSessionRepository();
      const writer = await getSessionManager({ sessionRepository });
      const ids: string[] = [];
      for (const worktreeId of ['branch-a', 'branch-b']) {
        const s = await writer.createSession(
          {
            type: 'worktree',
            locationPath: '/test/path',
            repositoryId: 'repo-1',
            worktreeId,
            agentId: 'claude-code',
          },
          { createdBy: `user-${worktreeId}` },
        );
        await writer.pauseSession(s.id, 'user');
        ids.push(s.id);
      }

      const lookedUp: string[] = [];
      const usernameLookup = new UsernameLookupService(
        createStubUserRepository(async (id) => {
          lookedUp.push(id);
          throw new Error('user repository down');
        }),
      );
      const reader = await getSessionManager({ sessionRepository, usernameLookup });

      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        const paused = await reader.getAllPausedSessions();
        expect(paused.map((s) => s.id).sort()).toEqual([...ids].sort());
        // Presence control: the rejection really came from the repository call.
        expect(lookedUp.sort()).toEqual(['user-branch-a', 'user-branch-b']);
        const primeWarns = warnSpy.mock.calls.filter((c) =>
          c.some((a) => a === 'Failed to prime usernames for paused sessions; continuing without them')
        );
        expect(primeWarns).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('resolveWorktreeOwnerUsername (Issue #1623 paused-worktree gap)', () => {
    // Same stubUserRepo construction as the "resolveSpawnUsername wiring"
    // describe block above: resolves two known createdBy UUIDs to
    // deterministic usernames, falling back to the server process user for
    // anything else (never asserted on directly in these tests).
    // user-other-uuid exists only for the type-filter test below.
    function buildStubUserRepo(): UserRepository {
      return {
        async upsertByOsUid(): Promise<AuthUser> {
          throw new Error('upsertByOsUid not used by this test');
        },
        async findById(id: string): Promise<AuthUser | null> {
          if (id === 'user-shared-uuid') {
            return { id, username: 'shared1', homeDir: '/home/shared1' };
          }
          if (id === 'user-other-uuid') {
            return { id, username: 'otheruser', homeDir: '/home/otheruser' };
          }
          return null;
        },
        async findByUsername() { return null; },
        async findAll() { return []; },
        async getOsUidById(): Promise<number | null | undefined> {
          throw new Error('getOsUidById not used by this test');
        },
        async refreshOsIdentity(): Promise<AuthUser> {
          throw new Error('refreshOsIdentity not used by this test');
        },
        async getPreferences(): Promise<null> {
          return null;
        },
        async setPreferences(): Promise<boolean> {
          return true;
        },
      };
    }

    async function getSessionManagerWithUserRepo(userRepository: UserRepository) {
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        userRepository,
      });
    }

    it('resolves the spawn user of a LIVE (in-memory) session owning the path', async () => {
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());
      await manager.createSession(
        { type: 'worktree', locationPath: '/test/live-path', repositoryId: 'repo-1', worktreeId: 'feature-x', agentId: 'claude-code' },
        { createdBy: 'user-shared-uuid' },
      );

      const result = await manager.resolveWorktreeOwnerUsername('/test/live-path');
      expect(result).toBe('shared1');
    });

    it('resolves the spawn user of a PAUSED (persisted-but-not-in-memory) session owning the path', async () => {
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/paused-path', repositoryId: 'repo-1', worktreeId: 'feature-y', agentId: 'claude-code' },
        { createdBy: 'user-shared-uuid' },
      );

      await manager.pauseSession(session.id, 'user');

      // Not in the in-memory map any more -- getAllSessions() must miss it.
      const liveSessions: Session[] = manager.getAllSessions();
      expect(liveSessions.find((s) => s.locationPath === '/test/paused-path')).toBeUndefined();

      const result = await manager.resolveWorktreeOwnerUsername('/test/paused-path');
      expect(result).toBe('shared1');
    });

    it.each([
      ['has no createdBy', undefined],
      ['has a createdBy that matches no user', 'user-unknown-uuid'],
    ])('returns null for a LIVE session that %s', async (_label, createdBy) => {
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());
      await manager.createSession(
        { type: 'worktree', locationPath: '/test/live-path', repositoryId: 'repo-1', worktreeId: 'feature-u', agentId: 'claude-code' },
        { createdBy },
      );

      expect(await manager.resolveWorktreeOwnerUsername('/test/live-path')).toBeNull();
    });

    it.each([
      ['has no createdBy', undefined],
      ['has a createdBy that matches no user', 'user-unknown-uuid'],
    ])('returns null for a PAUSED session that %s', async (_label, createdBy) => {
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());
      const session = await manager.createSession(
        { type: 'worktree', locationPath: '/test/paused-path', repositoryId: 'repo-1', worktreeId: 'feature-v', agentId: 'claude-code' },
        { createdBy },
      );
      await manager.pauseSession(session.id, 'user');

      expect(await manager.resolveWorktreeOwnerUsername('/test/paused-path')).toBeNull();
    });

    it('returns null when no session (live or paused) owns the path', async () => {
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());

      const result = await manager.resolveWorktreeOwnerUsername('/test/nobody-owns-this-path');
      expect(result).toBeNull();
    });

    it('prefers the WORKTREE session over a QUICK session sharing the same locationPath', async () => {
      // Quick sessions are not guaranteed a unique path namespace from
      // worktree sessions. The quick session is created FIRST so it has
      // the earlier Map insertion order -- `getAllSessions()` iterates
      // `this.sessions.values()` in insertion order, so an unfiltered
      // `.find()` would match the quick session first.
      //
      // Polarity measured directly (not just reasoned about): removing
      // `s.type === 'worktree' &&` from the live-session predicate in
      // resolveWorktreeOwnerUsername makes this test observe 'otheruser'
      // (the quick session's owner) instead of 'shared1' -- confirming the
      // break direction is "quick session wins", matching the insertion
      // order above, not an unrelated failure shape.
      const manager = await getSessionManagerWithUserRepo(buildStubUserRepo());
      await manager.createSession(
        { type: 'quick', locationPath: '/test/shared-path', agentId: 'claude-code' },
        { createdBy: 'user-other-uuid' },
      );
      await manager.createSession(
        { type: 'worktree', locationPath: '/test/shared-path', repositoryId: 'repo-1', worktreeId: 'feature-z', agentId: 'claude-code' },
        { createdBy: 'user-shared-uuid' },
      );

      const result = await manager.resolveWorktreeOwnerUsername('/test/shared-path');
      expect(result).toBe('shared1');
    });
  });

  describe('repository env var template expansion', () => {
    it('should expand template placeholders in repository env vars when creating a worker', async () => {
      // Create a manager with a repo env lookup that resolves 'repo-1' to
      // a repository whose envVars contain template placeholders.
      const envLookup = makeRepositoryEnvLookup({
        mapping: {
          'repo-1': {
            name: 'my-repo',
            path: '/test/repo',
            envVars: 'PORT={{WORKTREE_NUM * 100}}\nBRANCH_NAME={{BRANCH}}\nREPO_DIR={{REPO}}',
          },
        },
        getWorktreeIndexNumber: async () => 3,
      });
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: repositoryLookupFromSlug(async (id: string) => (id === 'repo-1' ? 'my-repo' : undefined)),
        repositoryEnvLookup: envLookup,
      });

      // Mock getCurrentBranch to return a known branch name
      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('feature-xyz'));

      // Create a worktree session (which triggers worker creation with env vars)
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-xyz',
        agentId: 'claude-code',
      });

      expect(session.workers.length).toBeGreaterThanOrEqual(1);

      // The agent worker PTY spawn should have received the expanded env vars.
      // ptyFactory.spawn is called with (cmd, args, opts) where opts.env has the env vars.
      expect(ptyFactory.spawn.mock.calls.length).toBeGreaterThanOrEqual(1);
      const spawnOptions = ptyFactory.spawn.mock.calls[0][2];
      const spawnEnv = spawnOptions.env ?? {};

      // WORKTREE_NUM=3, so {{WORKTREE_NUM * 100}} should expand to '300'
      expect(spawnEnv.PORT).toBe('300');
      // {{BRANCH}} should expand to the mocked branch name
      expect(spawnEnv.BRANCH_NAME).toBe('feature-xyz');
      // {{REPO}} is the checkout directory name ('repo'), not the display name ('my-repo')
      expect(spawnEnv.REPO_DIR).toBe('repo');
    });

    it('resolves the session spawn user and threads it into gitGetCurrentBranch (Issue #1623)', async () => {
      // Same template-expansion shape as the test above, but with a
      // createdBy + userRepository so the `{{branch}}` resolution's git
      // read runs as the SESSION'S SPAWN USER, not the server process user
      // (multi-user mode must not read the branch of a user-owned worktree
      // as the server's own OS user -- #1622's rule).
      //
      // Polarity measured: reverting `getRepositoryEnvVars` to call
      // `gitGetCurrentBranch(session.locationPath)` (no 2nd arg) makes the
      // assertion below fail (`toHaveBeenCalledWith` receives only 1 arg).
      const envLookup = makeRepositoryEnvLookup({
        mapping: {
          'repo-1': {
            name: 'my-repo',
            path: '/test/repo',
            envVars: 'BRANCH_NAME={{BRANCH}}',
          },
        },
        getWorktreeIndexNumber: async () => 3,
      });

      const stubUserRepo: UserRepository = {
        async upsertByOsUid(): Promise<AuthUser> {
          throw new Error('upsertByOsUid not used by this test');
        },
        async findById(id: string): Promise<AuthUser | null> {
          if (id === 'user-shared-uuid') {
            return { id, username: 'shared1', homeDir: '/home/shared1' };
          }
          return null;
        },
        async findByUsername() { return null; },
        async findAll() { return []; },
        async getOsUidById(): Promise<number | null | undefined> {
          throw new Error('getOsUidById not used by this test');
        },
        async refreshOsIdentity(): Promise<AuthUser> {
          throw new Error('refreshOsIdentity not used by this test');
        },
        async getPreferences(): Promise<null> {
          return null;
        },
        async setPreferences(): Promise<boolean> {
          return true;
        },
      };

      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: repositoryLookupFromSlug(async (id: string) => (id === 'repo-1' ? 'my-repo' : undefined)),
        repositoryEnvLookup: envLookup,
        userRepository: stubUserRepo,
      });

      mockGit.getCurrentBranch.mockImplementation(() => Promise.resolve('feature-xyz'));

      await manager.createSession(
        {
          type: 'worktree',
          locationPath: '/test/path',
          repositoryId: 'repo-1',
          worktreeId: 'feature-xyz',
          agentId: 'claude-code',
        },
        { createdBy: 'user-shared-uuid' },
      );

      expect(mockGit.getCurrentBranch.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(mockGit.getCurrentBranch.mock.calls[0]).toEqual(['/test/path', 'shared1']);
    });

    it('skips the git call entirely on the no-template fast path', async () => {
      // Existing behaviour pin, unaffected by the #1623 identity threading
      // above: when no env var value contains a template placeholder,
      // getRepositoryEnvVars returns early and never calls gitGetCurrentBranch.
      const envLookup = makeRepositoryEnvLookup({
        mapping: {
          'repo-1': {
            name: 'my-repo',
            path: '/test/repo',
            envVars: 'PLAIN_VAR=no-templates-here',
          },
        },
        getWorktreeIndexNumber: async () => 3,
      });
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: repositoryLookupFromSlug(async (id: string) => (id === 'repo-1' ? 'my-repo' : undefined)),
        repositoryEnvLookup: envLookup,
      });

      await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-xyz',
        agentId: 'claude-code',
      });

      expect(mockGit.getCurrentBranch.mock.calls.length).toBe(0);
    });
  });

  describe('error recovery', () => {
    it('should propagate callback errors (caller is responsible for error handling)', async () => {
      const manager = await getSessionManager();

      const throwingCallback = mock(() => {
        throw new Error('Callback error');
      });

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData: throwingCallback,
        onExit: mock(() => {}),
      });

      // Callback errors propagate - this documents the expected behavior
      // Callers (e.g., WebSocket handlers) should wrap callbacks with try-catch
      expect(() => {
        ptyFactory.instances[0].simulateData('test');
      }).toThrow('Callback error');
    });

    it('should mark worker as stopped on PTY exit', async () => {
      const manager = await getSessionManager();

      const onExit = mock(() => {});
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const agentWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId = agentWorker.id;
      manager.attachWorkerCallbacks(session.id, workerId, {
        onData: mock(() => {}),
        onExit,
      });

      // Simulate PTY crash with non-zero exit (signal 9 = SIGKILL)
      ptyFactory.instances[0].simulateExit(1, 9);

      expect(onExit).toHaveBeenCalledWith(1, '9', 'unexpected');
    });

    it('should continue operating after one session crashes', async () => {
      const manager = await getSessionManager();

      // Create two sessions
      await manager.createSession({ type: 'quick', locationPath: '/path/1', agentId: 'claude-code' });
      const session2 = await manager.createSession({ type: 'quick', locationPath: '/path/2', agentId: 'claude-code' });
      const agentWorker2 = session2.workers.find((w: Worker) => w.type === 'agent')!;
      const workerId2 = agentWorker2.id;

      // First session crashes (signal 11 = SIGSEGV)
      ptyFactory.instances[0].simulateExit(1, 11);

      // Second session should still work
      expect(manager.getSession(session2.id)).toBeDefined();
      expect(manager.writeWorkerInput(session2.id, workerId2, 'test')).toBe(true);
    });
  });

  // ========== templateVars persistence ==========

  describe('templateVars lifetime', () => {
    it('should keep templateVars on the in-memory session but not in the persisted row', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
        templateVars: { env: 'staging' },
      });

      expect(manager.getSession(session.id)).toBeDefined();
      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted).not.toBeNull();
      expect('templateVars' in persisted!).toBe(false);
    });

    it('should resume a paused session without templateVars', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
        templateVars: { env: 'staging' },
      });

      await manager.pauseSession(session.id, 'user');
      expect(manager.getSession(session.id)).toBeUndefined();
      const ptyCountBefore = ptyFactory.instances.length;

      const resumed = await manager.resumeSession(session.id);

      expect(resumed?.session.id).toBe(session.id);
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 1);
      const persisted = await manager.getSessionRepository().findById(session.id);
      expect('templateVars' in persisted!).toBe(false);
    });
  });

  describe('auto-resume on server restart', () => {
    it('should auto-resume sessions that were active before server died', async () => {
      const manager = await getSessionManager();

      // Create an active session
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const sessionId = session.id;

      // Simulate server restart — session was active (not paused by user)
      const manager2 = await simulateServerRestart();

      // Session should be auto-resumed (back in memory)
      const resumed = manager2.getSession(sessionId);
      expect(resumed).toBeDefined();
      expect(resumed!.status).toBe('active');
    });

    it('should NOT auto-resume sessions that were explicitly paused by user', async () => {
      const manager = await getSessionManager();

      // Create a worktree session (only worktree sessions can be paused)
      const session = await manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
      const sessionId = session.id;
      const paused = await manager.pauseSession(sessionId, 'user');
      expect(paused.paused).toBe(true);

      // Simulate server restart
      const manager2 = await simulateServerRestart();

      // Session should NOT be in memory (still paused)
      expect(manager2.getSession(sessionId)).toBeUndefined();
    });

    it('should continue resuming other sessions if one fails', async () => {
      const manager = await getSessionManager();

      // Create two active sessions
      const session1 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const session2 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path2',
        agentId: 'claude-code',
      });

      // Simulate server restart — both sessions were active and should be auto-resumed
      const manager2 = await simulateServerRestart();

      const s1 = manager2.getSession(session1.id);
      const s2 = manager2.getSession(session2.id);
      // At least both should be attempted — both should succeed
      expect(s1).toBeDefined();
      expect(s2).toBeDefined();
    });
  });

  describe('resolveSpawnUsername wiring for orphan cleanup (Issue #1197 Part A)', () => {
    // Verifies the SessionManager-level plumbing this PR adds:
    // SessionInitializationService now receives `resolveSpawnUsername:
    // (createdBy) => resolveSpawnUsername(createdBy, this.userRepository)`,
    // so an injected userRepository must be reachable from
    // killOrphanWorkers's resolution of session.createdBy during
    // restart-triggered orphan cleanup.
    //
    // Isolation from the auto-resume confound: SessionPauseResumeService's
    // own auto-resume path (session-pause-resume-service.ts:259)
    // independently resolves the same createdBy through the same shared
    // `this.userRepository`, but ONLY for sessions that reach
    // `autoResumeSessionIds`. A session persisted with `recoveryState:
    // 'orphaned'` is kept-but-never-auto-resumed by
    // `initializeSessions()` (it `continue`s before touching
    // killOrphanWorkers or the auto-resume list at all -- see
    // session-initialization-service.ts's early recoveryState check), and
    // since it is also never loaded into `this.sessions`, it is picked up by
    // the LATER `cleanupOrphanProcesses()` pass instead (dead serverPid +
    // not in-memory -- no comparison to the new server's own pid is
    // involved), which is the ONLY code path calling
    // `resolveSpawnUsername(session.createdBy)` for this session. This
    // isolates the assertion to precisely the SessionInitializationService
    // wiring this PR adds, with no auto-resume confound.
    //
    // An orphaned session gets no pid signal (`killOrphanWorkers` is not
    // called), so the only resolver call for it is the one by
    // `sweepSessionProcesses` (the SESSION_ID marker sweep), which must run as
    // the resolved user.
    it('resolves session.createdBy via the injected userRepository during restart-triggered orphan cleanup', async () => {
      const findByIdCalls: string[] = [];
      const stubUserRepo: UserRepository = {
        async upsertByOsUid(): Promise<AuthUser> {
          throw new Error('upsertByOsUid not used by this test');
        },
        async findById(id: string): Promise<AuthUser | null> {
          findByIdCalls.push(id);
          if (id === 'user-alice-uuid') {
            return { id, username: 'alice', homeDir: '/home/alice' };
          }
          return null;
        },
        async findByUsername() { return null; },
        async findAll() { return []; },
        async getOsUidById(): Promise<number | null | undefined> {
          throw new Error('getOsUidById not used by this test');
        },
        async refreshOsIdentity(): Promise<AuthUser> {
          throw new Error('refreshOsIdentity not used by this test');
        },
        async getPreferences(): Promise<null> {
          return null;
        },
        async setPreferences(): Promise<boolean> {
          return true;
        },
      };

      // This test verifies resolveSpawnUsername's call count/args and the user
      // the sweep is handed, not the sweep's own behavior -- inject a recording
      // fake so it doesn't also spawn a real subprocess (`sweepOrphanProcesses`
      // always spawns one regardless of AUTH_MODE, unlike killOrphanWorkers's
      // cheap in-process non-elevated fallback).
      const sweptAs: Array<string | null | undefined> = [];
      const noopSweepOrphanProcessesImpl: typeof sweepOrphanProcesses = async (_sessionId, username) => {
        sweptAs.push(username);
        return {
          killedCount: 0,
          raw: { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false },
        };
      };

      const module1 = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module1.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        userRepository: stubUserRepo,
        sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
      });

      const session = await manager.createSession(
        { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
        { createdBy: 'user-alice-uuid' },
      );

      // Force this session into the preserved-but-never-auto-resumed
      // recoveryState so restart routes it through cleanupOrphanProcesses()
      // only (see the isolation note above), not through
      // SessionPauseResumeService's independent resolver call.
      //
      // NOTE: this test's SessionManager is given a JsonSessionRepository
      // explicitly (`createTestSessionRepository`; this file never injects a
      // SqliteSessionRepository), whose
      // `update()` does NOT support the recoveryState/orphanedAt/orphanedReason
      // fields (see json-session-repository.ts -- only SqliteSessionRepository's
      // update() handles them). `update()` here would return `true` while
      // silently no-op'ing those fields. Use `findById` + `save()` (a full
      // record replace, which JsonSessionRepository does support) instead.
      const persistedSession = await manager.getSessionRepository().findById(session.id);
      if (!persistedSession) throw new Error('session must exist immediately after createSession');
      await manager.getSessionRepository().save({
        ...persistedSession,
        recoveryState: 'orphaned',
        orphanedAt: 0,
        orphanedReason: 'test-forced-orphan-for-wiring-isolation',
      });

      // createSession's own worker activation already resolves createdBy via
      // the worker-lifecycle-manager wiring (session-manager.ts:283/332), so
      // findByIdCalls may already contain 'user-alice-uuid' at this point.
      // Checkpoint here so the assertion below isolates the call made by the
      // RESTART-triggered orphan-cleanup path specifically.
      const callsBeforeRestart = findByIdCalls.length;

      // Simulate server restart with the SAME stub userRepository injected.
      // cleanupOrphanProcesses() calls resolveSpawnUsername(session.createdBy)
      // once for this session, via sweepSessionProcesses, which must route
      // through this repository.
      mockProcess.markDead(process.pid);
      const module2 = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      await module2.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        userRepository: stubUserRepo,
        sweepOrphanProcessesImpl: noopSweepOrphanProcessesImpl,
      });

      const callsDuringRestart = findByIdCalls.slice(callsBeforeRestart);
      expect(callsDuringRestart).toEqual(['user-alice-uuid']);
      expect(sweptAs).toEqual(['alice']);
    });
  });

  describe('renameWorker', () => {
    const STUB_EMBEDDED_DEF = {
      id: 'rename-embedded-agent',
      name: 'Stub Model',
      engine: 'openai-api' as const,
      isBuiltIn: false,
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
      createdBy: 'test-user-id',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    };

    async function getManager() {
      return getSessionManager({
        embeddedAgentManager: {
          getEmbeddedAgent: (id: string) => (id === STUB_EMBEDDED_DEF.id ? STUB_EMBEDDED_DEF : undefined),
        },
      });
    }

    describe.each(['agent', 'terminal', 'git-diff', 'file-viewer', 'embedded-agent'] as const)(
      'for a %s worker',
      (workerType) => {
        async function setup() {
          const manager = await getManager();
          const session = await manager.createSession(
            workerType === 'embedded-agent'
              ? { type: 'quick', locationPath: '/test/path', embeddedAgentId: STUB_EMBEDDED_DEF.id }
              : { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' },
          );
          if (workerType === 'terminal') {
            await manager.createWorker(session.id, { type: 'terminal' });
          }
          if (workerType === 'file-viewer') {
            await manager.createWorker(session.id, { type: 'file-viewer' });
          }
          const worker = manager.getSession(session.id)!.workers.find((w) => w.type === workerType);
          expect(worker).toBeDefined();
          return { manager, sessionId: session.id, workerId: worker!.id };
        }

        it('persists the new name (re-read through the session repository)', async () => {
          const { manager, sessionId, workerId } = await setup();

          const renamed = await manager.renameWorker(sessionId, workerId, 'build watch');

          expect(renamed?.name).toBe('build watch');
          const persisted = await manager.getSessionRepository().findById(sessionId);
          expect(persisted!.workers.find((w) => w.id === workerId)!.name).toBe('build watch');
        });

        it('broadcasts exactly one session update carrying the new name', async () => {
          const { manager, sessionId, workerId } = await setup();
          const onSessionUpdated = mock(() => {});
          manager.setSessionLifecycleCallbacks({ onSessionUpdated });

          await manager.renameWorker(sessionId, workerId, 'build watch');

          expect(onSessionUpdated).toHaveBeenCalledTimes(1);
          expect(onSessionUpdated).toHaveBeenCalledWith(
            expect.objectContaining({
              id: sessionId,
              workers: expect.arrayContaining([
                expect.objectContaining({ id: workerId, name: 'build watch' }),
              ]),
            }),
          );
        });
      },
    );

    it('returns null without persisting or broadcasting for an unknown worker', async () => {
      const manager = await getManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });
      const before = await manager.getSessionRepository().findById(session.id);
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const result = await manager.renameWorker(session.id, 'no-such-worker', 'x');

      expect(result).toBeNull();
      expect(onSessionUpdated).not.toHaveBeenCalled();
      expect(await manager.getSessionRepository().findById(session.id)).toEqual(before);
    });

    it('returns null without broadcasting for an unknown session', async () => {
      const manager = await getManager();
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const result = await manager.renameWorker('no-such-session', 'no-such-worker', 'x');

      expect(result).toBeNull();
      expect(onSessionUpdated).not.toHaveBeenCalled();
    });
  });

  describe('setProcessCleanupCallback', () => {
    it('should accept a cleanup callback without error', async () => {
      const sm = await getSessionManager();
      const callback = mock(() => {});
      sm.setProcessCleanupCallback(callback);
      // Callback is stored and will be called on session deletion (tested in session-deletion-service.test.ts)
    });
  });

  describe('file-viewer worker', () => {
    async function createSessionWithViewer(type: 'quick' | 'worktree' = 'quick') {
      const manager = await getSessionManager();
      const session = await manager.createSession(
        type === 'quick'
          ? { type: 'quick', locationPath: '/test/path', agentId: 'claude-code' }
          : {
              type: 'worktree',
              locationPath: '/test/path',
              repositoryId: 'repo-1',
              worktreeId: 'feature-branch',
              agentId: 'claude-code',
            },
      );
      const viewer = await manager.createWorker(session.id, { type: 'file-viewer' });
      expect(viewer).not.toBeNull();
      return { manager, session, viewer: viewer! };
    }

    it('createSession creates exactly the initial worker and Diff -- it never auto-creates a viewer (opt-in, unlike git-diff)', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });

      expect(session.workers.map((w: Worker) => w.type)).toEqual(['agent', 'git-diff']);
      expect(session.workers.some((w: Worker) => w.type === 'file-viewer')).toBe(false);
    });

    it('createWorker adds a bare worker: named File Viewer, no process spawned, public shape has no extra field', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const ptyCountBefore = ptyFactory.instances.length;

      const viewer = await manager.createWorker(session.id, { type: 'file-viewer' });

      expect(viewer).toEqual({
        id: expect.any(String),
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: expect.any(String),
      });
      expect(ptyFactory.instances.length).toBe(ptyCountBefore);
      expect(manager.getSession(session.id)!.workers.map((w) => w.type)).toEqual(['agent', 'git-diff', 'file-viewer']);
    });

    it('an explicit name wins over the default', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const viewer = await manager.createWorker(session.id, { type: 'file-viewer', name: 'Docs' });
      expect(viewer!.name).toBe('Docs');
    });

    it('is persisted as a file-viewer row and broadcast in the session update', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const onSessionUpdated = mock(() => {});
      manager.setSessionLifecycleCallbacks({ onSessionUpdated });

      const viewer = await manager.createWorker(session.id, { type: 'file-viewer' });

      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted!.workers.find((w) => w.id === viewer!.id)).toEqual({
        id: viewer!.id,
        type: 'file-viewer',
        name: 'File Viewer',
        createdAt: viewer!.createdAt,
      });
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          workers: expect.arrayContaining([expect.objectContaining({ id: viewer!.id, type: 'file-viewer' })]),
        }),
      );
    });

    it('deleteWorker removes it from memory and from storage without touching the PTY worker', async () => {
      const { manager, session, viewer } = await createSessionWithViewer();
      const agent = session.workers.find((w: Worker) => w.type === 'agent')!;

      expect(await manager.deleteWorker(session.id, viewer.id)).toBe(true);

      expect(manager.getSession(session.id)!.workers.map((w) => w.id)).not.toContain(viewer.id);
      expect(manager.getSession(session.id)!.workers.map((w) => w.id)).toContain(agent.id);
      const persisted = await manager.getSessionRepository().findById(session.id);
      expect(persisted!.workers.map((w) => w.id)).not.toContain(viewer.id);
      expect(ptyFactory.instances.at(0)!.killed).toBe(false);
    });

    it('survives pause and resume as a file-viewer worker, and resume spawns no extra process', async () => {
      const { manager, session, viewer } = await createSessionWithViewer('worktree');

      expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);
      const ptyCountBeforeResume = ptyFactory.instances.length;
      const resumed = await manager.resumeSession(session.id);

      expect(resumed).not.toBeNull();
      expect(resumed!.session.workers.find((w) => w.id === viewer.id)).toEqual(viewer);
      // only the agent PTY is revived; the viewer has nothing to activate
      expect(ptyFactory.instances.length).toBe(ptyCountBeforeResume + 1);
    });

    it('a session paused before a server restart resumes on a fresh manager with the viewer restored from storage', async () => {
      const { manager, session, viewer } = await createSessionWithViewer('worktree');
      await manager.pauseSession(session.id, 'user');

      const manager2 = await simulateServerRestart();
      const resumed = await manager2.resumeSession(session.id);

      expect(resumed).not.toBeNull();
      expect(resumed!.session.workers.find((w: Worker) => w.id === viewer.id)).toEqual(viewer);
    });

    it('deleteSession with a viewer succeeds and kills the PTY worker', async () => {
      const { manager, session } = await createSessionWithViewer();
      expect(await manager.deleteSession(session.id)).toBe(true);
      expect(manager.getSession(session.id)).toBeUndefined();
      expect(ptyFactory.instances.at(0)!.killed).toBe(true);
    });

    it('is not a message target or source, and not a notification target', async () => {
      const { manager, session, viewer } = await createSessionWithViewer();
      const agent = session.workers.find((w: Worker) => w.type === 'agent')!;

      // The guard is an early exit: without it the PTY injection would be attempted (and fail) for
      // a worker that has no PTY, so the observable is that no injection is even tried.
      const injectSpy = spyOn(manager['ptyMessageInjectionService'], 'injectMessage');
      try {
        expect(await manager.sendMessage(session.id, null, viewer.id, 'hi')).toBeNull();
        expect(await manager.sendMessage(session.id, viewer.id, agent.id, 'hi')).toBeNull();
        expect(injectSpy).not.toHaveBeenCalled();
      } finally {
        injectSpy.mockRestore();
      }
      const params: PtyNotificationParams = {
        kind: 'internal-timer',
        tag: 'internal:timer',
        fields: { timerId: 't1', action: 'check', fireCount: '1', nextIntervalSeconds: '60', nextFireAt: '2026-01-01T00:01:00.000Z' },
        intent: 'inform',
      };
      const result = await manager.deliverWorkerNotification(session.id, viewer.id, params);
      expect(result).toEqual({ ok: false, error: expect.any(String), reason: 'unsupported-worker' });
    });

    it('has no PTY and no output stream: restore is refused, history / epoch / offset read as absent', async () => {
      const { manager, session, viewer } = await createSessionWithViewer();

      const restore = await manager.restoreWorker(session.id, viewer.id);
      expect(restore.success).toBe(false);
      expect(await manager.getWorkerOutputHistory(session.id, viewer.id)).toBeNull();
      expect(await manager.getWorkerHistoryRange(session.id, viewer.id, 0)).toBeNull();
      expect(manager.getWorkerEpoch(session.id, viewer.id)).toBeNull();
      expect(await manager.getCurrentOutputOffset(session.id, viewer.id)).toBe(0);
      expect(manager.attachWorkerCallbacks(session.id, viewer.id, {} as Parameters<typeof manager.attachWorkerCallbacks>[2])).toBeNull();
    });
  });

  describe('restartAllAgentWorkers', () => {
    it('should restart agent workers across multiple sessions', async () => {
      const manager = await getSessionManager();

      const session1 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path1',
        agentId: 'claude-code',
      });
      const session2 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path2',
        agentId: 'claude-code',
      });

      const ptyCountBefore = ptyFactory.instances.length;

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.restarted).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.results).toHaveLength(2);
      expect(result.results.every((r: { outcome: string }) => r.outcome === 'restarted')).toBe(true);
      // Each restart should create a new PTY
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 2);

      // Verify both sessions are represented
      const sessionIds = result.results.map((r: { sessionId: string }) => r.sessionId);
      expect(sessionIds).toContain(session1.id);
      expect(sessionIds).toContain(session2.id);
    });

    it('skips file-viewer workers silently: no result row, no failure, no extra process', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({ type: 'quick', locationPath: '/test/path', agentId: 'claude-code' });
      const viewer = await manager.createWorker(session.id, { type: 'file-viewer' });
      const ptyCountBefore = ptyFactory.instances.length;

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.results.map((r: { workerId: string }) => r.workerId)).not.toContain(viewer!.id);
      expect(result.results).toHaveLength(1);
      expect(result.failed).toBe(0);
      expect(result.restarted).toBe(1);
      expect(ptyFactory.instances.length).toBe(ptyCountBefore + 1);
      expect(manager.getSession(session.id)!.workers.some((w) => w.id === viewer!.id)).toBe(true);
    });

    // Issue #1299 PR-2 AC test T1: inverts the PR-1 pin above -- PR-1
    // guarded that 'system' had NOT leaked in early (this bulk path still
    // used 'fresh'); this guards that 'system' HAS landed. With 'fresh'
    // restored at session-manager.ts:1573 this test fails -- measured:
    // confirmed FAILS. Received `"claude ''\r"` (the fresh command template
    // 'claude {{model:+--model}}{{prompt}}' with an empty prompt, not the
    // continue template).
    //
    // Behavior this Issue changes: the worker mints a console-owned
    // conversation id on its fresh creation activation, so the restart's
    // continue path now resumes that id via --resume rather than the
    // directory-scoped bare -c.
    it("restarts with the continue template (--resume <id>) when no initial prompt is owed [POLARITY]", async () => {
      const manager = await getSessionManager();
      await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.restartAllAgentWorkers({ kind: 'all' });

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      // 'system' resolves to 'continue' when no initial prompt is owed
      // (Issue #1299 R2) -- the builtin agent's continueTemplate expands to
      // 'claude --resume <id>' for a worker with a minted conversation id
      // (Issue #1299 PR-2 also gave it a {{model:+--model}} substitution
      // point -- see claude-code.ts).
      expect(newestPty!.writtenData.join('')).toContain('--resume');
      expect(newestPty!.writtenData.join('')).not.toContain("'-c'");
    });

    /**
     * Command-discriminating fake `runAsUser`, mirroring the pattern already
     * used at :1717 (`createCapturingRunAsUser` inside the
     * 'lookupOsUserFn / runAsUserImpl passthrough to WorkerManager' describe
     * block). Deliberately duplicated here rather than hoisted: it's a 6-line
     * test-only stub used from a different `describe` block, not worth a
     * cross-describe refactor for 2 occurrences (workflow.md Duplication Check).
     */
    function createCapturingRunAsUser() {
      const writeCalls: RunAsUserOpts[] = [];
      const fake: typeof runAsUser = async (opts) => {
        if (opts.command.includes('cat >')) {
          writeCalls.push(opts);
        }
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, cwdFailed: false };
      };
      return { fake, writeCalls };
    }

    it('delivers the pending initial prompt instead of continuing when the prompt is owed', async () => {
      // AC deviation note (Architect-approved, 2026-09-03): the AC's literal
      // wording says "PTY writtenData contains the prompt text". Verified
      // against the real mechanism (worker-manager.ts's anti-truncation
      // design, lib/template.ts's expandTemplate): a delivered initialPrompt
      // is always injected via `"$(cat '<promptFilePath>')"` command
      // substitution, never as raw text on the command line (canonical-mode
      // tty input buffers are too small for a long prompt). writtenData can
      // only prove the FILE-SUBSTITUTION path was selected (not the continue
      // template); the raw prompt text is only observable via the write call
      // that populated that file, captured below the same way
      // createCapturingRunAsUser() does at :1717.
      const { fake: fakeRunAsUser, writeCalls } = createCapturingRunAsUser();
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        runAsUserImpl: fakeRunAsUser,
      });

      // Disable sentinel auto-emit so the INITIAL worker's creation-time
      // delivery attempt never completes -- eligible, but undelivered.
      ptyFactory.setAutoEmitSentinel(false);
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        initialPrompt: 'UNIQUE_T2_PROMPT_MARKER',
      });
      expect(session.initialPromptDelivered).not.toBe(true);
      const initialWorker = session.workers.find((w: Worker) => w.type === 'agent')!;
      const baselineWriteCalls = writeCalls.length;

      // Re-enable for the restart's fresh PTY so delivery can complete.
      ptyFactory.setAutoEmitSentinel(true);

      await manager.restartAllAgentWorkers({ kind: 'all' });

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      const written = newestPty!.writtenData.join('');
      expect(written).not.toContain('claude -c');
      // Command-substitution syntax for THIS worker's prompt file proves the
      // deliver path (commandTemplate) was selected, not the continue path.
      expect(written).toContain('$(cat');
      expect(written).toContain(`${initialWorker.id}.prompt`);

      // The actual prompt text is only observable via the write call.
      const newWriteCalls = writeCalls.slice(baselineWriteCalls);
      expect(newWriteCalls.length).toBeGreaterThan(0);
      expect(newWriteCalls.some((c) => c.stdin === 'UNIQUE_T2_PROMPT_MARKER')).toBe(true);

      // Polarity note: this test passes under BOTH 'fresh' and 'system' by
      // design -- both resolve an owed obligation to
      // 'deliver-initial-prompt'. T3 below is what separates the two.
    });

    it('continues (does not redeliver) when the initial prompt was already delivered', async () => {
      const { fake: fakeRunAsUser, writeCalls } = createCapturingRunAsUser();
      const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
      const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
        userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
        pathExists: mockPathExists,
        jobQueue: testJobQueue,
        agentManager,
        mcpTokenRegistry: new McpTokenRegistry(),
        repositoryLookup: defaultRepositoryLookup,
        repositoryEnvLookup: defaultRepositoryEnvLookup,
        runAsUserImpl: fakeRunAsUser,
      });

      // Default auto-emit sentinel (on) lets creation deliver for real,
      // setting initialPromptDelivered = true before Restart All runs.
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        initialPrompt: 'UNIQUE_T3_PROMPT_MARKER',
      });
      expect(session.initialPromptDelivered).toBe(true);
      // Baseline taken AFTER creation, which legitimately wrote the prompt
      // file once. This test protects against a SECOND write on restart, not
      // "zero writes ever" -- smoke-verification-embedded.md's unscoped-presence discipline:
      // a bare "writeCalls is empty" assertion would be wrong here.
      const baselineWriteCalls = writeCalls.length;

      await manager.restartAllAgentWorkers({ kind: 'all' });

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      const written = newestPty!.writtenData.join('');
      // Behavior this Issue changes: the worker mints a conversation id on
      // creation's fresh activation, so this continue resumes it via
      // --resume rather than falling back to the directory-scoped bare -c.
      expect(written).toContain('--resume');
      expect(written).not.toContain("'-c'");
      expect(written).not.toContain('UNIQUE_T3_PROMPT_MARKER');
      expect(writeCalls.length).toBe(baselineWriteCalls);

      // Polarity: with 'fresh' restored at session-manager.ts:1573 this test
      // fails -- measured: confirmed FAILS. Received `"claude ''\r"` (the
      // fresh command template was selected instead, since 'fresh' never
      // selects the continue template regardless of whether the prompt was
      // already delivered).
    });

    it('treats a whitespace-only initialPrompt as not owed and continues', async () => {
      const manager = await getSessionManager();
      await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
        initialPrompt: '   ',
      });
      // A whitespace-only prompt never satisfies the obligation predicate's
      // `.trim()` check -- deliverInitialPromptOnActivation is false at
      // creation for this exact reason (worker-lifecycle-manager.ts computes
      // it as `!!initialPrompt?.trim()`), so there's nothing to redeliver.

      await manager.restartAllAgentWorkers({ kind: 'all' });

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      // Behavior this Issue changes: the worker mints a conversation id on
      // creation's fresh activation, so this continue resumes it via
      // --resume rather than the directory-scoped bare -c.
      expect(newestPty!.writtenData.join('')).toContain('--resume');
      expect(newestPty!.writtenData.join('')).not.toContain("'-c'");
    });

    // Issue #1299 PR-2 AC deviation, paragraph 2 (Architect-ruled product
    // fix, 2026-09-03 -- see claude-code.ts's continueTemplate comment):
    // T5's first draft found that under 'system' with no prompt owed, the
    // restart resolved to 'continue', and the builtin continueTemplate
    // ('claude -c') had NO {{model}} substitution point at all -- so a
    // worker's persisted model override (agent-surface.md Ruling 3: "the
    // override SURVIVES restarts") survived on the row but was silently
    // absent from the spawned command whenever the continue path was
    // selected. That gap was PRE-EXISTING on the per-session
    // RestartSessionDialog "Continue (-c)" path (T5c below pins the other
    // caller); this PR only widens the continue path's reach from
    // per-session restart to Restart All, which is why the fix lands here
    // rather than as a follow-up. The Architect's ruling: fix the template
    // (`continueTemplate: 'claude {{model:+--model}}-c'`), not the test --
    // T5 keeps its original written-command assertion.
    it("preserves the worker's model override across Restart All, including on the command line", async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
        model: 'claude-opus-4-6',
      });
      const initialWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      await manager.restartAllAgentWorkers({ kind: 'all' });

      // No initial prompt owed -> 'system' resolves to 'continue' (T1's
      // pin) -- continueTemplate now carries {{model:+--model}}, so an
      // override-bearing worker produces 'claude --model \'x\' --resume \'<id>\''.
      // Polarity: with claude-code.ts's continueTemplate change reverted to
      // the plain 'claude -c' literal, assertion (b) below fails --
      // confirmed FAILS. Received `"claude -c\r"` (no --model at all; see
      // the full-suite polarity re-run in the PR report).
      //
      // Behavior this Issue changes: the worker mints a conversation id on
      // creation's fresh activation, so this restart resumes it via
      // --resume rather than the directory-scoped bare -c.
      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      const written = newestPty!.writtenData.join('');
      expect(written).toContain("--model 'claude-opus-4-6'");
      expect(written).toContain('--resume');
      expect(written).not.toContain("'-c'");

      const restarted = manager.getWorker(session.id, initialWorker.id);
      // getWorker returns the InternalWorker union (not the shared Worker
      // type used elsewhere in this file). isInternalPtyWorker narrows to
      // InternalAgentWorker | InternalTerminalWorker; only the former
      // (type === 'agent') carries `model`, so narrow one step further via
      // the discriminant rather than casting through the unrelated `Worker`
      // type.
      expect(
        restarted && isInternalPtyWorker(restarted) && restarted.type === 'agent' ? restarted.model : undefined,
      ).toBe('claude-opus-4-6');
    });

    // T5b: the boundary control for T5 -- same scenario, no override. Proves
    // the template change is additive: a no-override worker still produces
    // the byte-identical 'claude -c' (no --model, no double space) rather
    // than, say, an empty '--model \'\' -c' artifact from a naive
    // implementation of the optional-argument form.
    //
    // Behavior this Issue changes: a brand-new worker now mints a
    // conversation id immediately at creation, so this test's ORIGINAL
    // no-override scenario no longer exercises the bare `-c` fallback at
    // all (it would resume via --resume like its siblings above). This
    // test is repurposed into the dedicated legacy-fallback pin: it
    // simulates a worker persisted before conversation-id minting existed
    // (sdkSessionId forced back to null right before the restart) to prove
    // that specific case still falls back to the exact, quoted literal
    // "claude '-c'" (not a substring check) rather than an unescaped
    // `claude -c`.
    it("restarts with exactly \"claude '-c'\" when the worker has no conversation id (legacy, pre-existing worker)", async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: CLAUDE_CODE_AGENT_ID,
      });
      const initialWorker = session.workers.find((w: Worker) => w.type === 'agent')!;

      // Simulate a worker persisted before conversation-id minting existed:
      // it has already been activated once (creation mints an id by
      // default), but we force the id back to null right before the
      // restart to reproduce the one case where the literal `-c` fallback
      // still applies.
      const restoredWorker = manager.getWorker(session.id, initialWorker.id);
      if (restoredWorker && isInternalPtyWorker(restoredWorker) && restoredWorker.type === 'agent') {
        restoredWorker.sdkSessionId = null;
      }

      await manager.restartAllAgentWorkers({ kind: 'all' });

      const newestPty = ptyFactory.instances.at(-1);
      expect(newestPty).toBeDefined();
      const commandWrite = newestPty!.writtenData.find((d: string) => d.endsWith('\r'));
      expect(commandWrite).toBeDefined();
      expect(commandWrite).toBe("claude '-c'; exit\r");
    });

    it('should restart the agent worker and report the terminal worker as skipped', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Add a terminal worker
      const terminalWorker = await manager.createWorker(session.id, { type: 'terminal', name: 'Shell' });

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      // The agent worker is restarted; the terminal worker is now visible in
      // the results as `skipped` rather than silently absent.
      expect(result.restarted).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.results).toHaveLength(2);
      expect(result.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ workerType: 'agent', outcome: 'restarted' }),
          expect.objectContaining({
            workerId: terminalWorker!.id,
            workerType: 'terminal',
            outcome: 'skipped',
          }),
        ]),
      );
    });

    it('should return empty results when no sessions exist', async () => {
      const manager = await getSessionManager();

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      expect(result.restarted).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.results).toHaveLength(0);
    });

    it('should continue restarting when one fails', async () => {
      const manager = await getSessionManager();

      // Create two sessions
      const session1 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path1',
        agentId: 'claude-code',
      });
      const session2 = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path2',
        agentId: 'claude-code',
      });

      // Stub restartAgentWorker to fail for session1 and succeed for session2
      const originalRestart = manager.restartAgentWorker.bind(manager);
      manager.restartAgentWorker = mock(
        async (...args: Parameters<typeof originalRestart>) => {
          const [targetSessionId] = args;
          if (targetSessionId === session1.id) {
            throw new Error('simulated failure');
          }
          return originalRestart(...args);
        },
      );

      const result = await manager.restartAllAgentWorkers({ kind: 'all' });

      // One failure should not block other restarts
      expect(result.restarted).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results).toHaveLength(2);
      expect(result.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: session1.id, outcome: 'failed' }),
          expect.objectContaining({ sessionId: session2.id, outcome: 'restarted' }),
        ]),
      );
    });

    // Issue #1519: restart-all now includes embedded-agent workers. These
    // tests use the same fake-spawn DI pattern as the "threads the
    // spawnAsUserFn option through" test above (mints a fresh fake subprocess
    // per spawn so a worker can be restarted -- i.e. spawn again -- within a
    // single test).
    describe('embedded-agent workers (Issue #1519)', () => {
      const STUB_DEF = {
        id: 'stub-def',
        name: 'Stub Model',
        engine: 'openai-api' as const,
        isBuiltIn: false,
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
        createdBy: 'test-user-id',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };

      function makeFakeSubprocess() {
        let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
        let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            stdoutCtrl = c;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(c) {
            stderrCtrl = c;
          },
        });
        let resolveExited!: (code: number) => void;
        const exited = new Promise<number>((resolve) => {
          resolveExited = resolve;
        });
        let exitSimulated = false;
        const simulateExit = (code: number) => {
          if (exitSimulated) return;
          exitSimulated = true;
          resolveExited(code);
          stdoutCtrl.close();
          stderrCtrl.close();
        };
        const stdin: FakeFileSink = { write: () => 0, end: () => 0, flush: () => 0 };
        const subprocess: FakeSubprocess = { pid: 4242, exited, stdin, stdout, stderr, kill: () => {} };
        return { subprocess, stdin, simulateExit };
      }

      async function createManagerWithFakeSpawn() {
        let current = makeFakeSubprocess();
        const fakeSpawnAsUserFn = mock(() => {
          current = makeFakeSubprocess();
          return toSpawnAsUserResult({ subprocess: current.subprocess, stdin: current.stdin });
        });

        const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
        const manager = await module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
          userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          pathExists: mockPathExists,
          jobQueue: testJobQueue,
          agentManager,
          mcpTokenRegistry: new McpTokenRegistry(),
          embeddedAgentManager: { getEmbeddedAgent: (id: string) => (id === 'stub-def' ? STUB_DEF : undefined) },
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
          spawnAsUserFn: fakeSpawnAsUserFn,
        });

        return { manager, fakeSpawnAsUserFn, current: () => current };
      }

      it('restarts an ACTIVE embedded-agent worker via deactivate then activate', async () => {
        const { manager, fakeSpawnAsUserFn, current } = await createManagerWithFakeSpawn();

        // embeddedAgentId (not agentId) makes the session's initial worker
        // itself embedded-agent, so no separate PTY-based agent worker is
        // created alongside it -- restartAllAgentWorkers would otherwise also
        // restart that PTY worker (a real spawn via ptyFactory), which is an
        // orthogonal concern to what these tests assert.
        const session = await manager.createSession(
          { type: 'quick', locationPath: '/test/path', embeddedAgentId: 'stub-def' },
          { createdBy: 'test-user-id' },
        );
        const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
        expect(worker).not.toBeUndefined();

        await manager.activateEmbeddedAgentWorker(session.id, worker!.id);
        expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);

        // Issue #1299 PR-2 T6 negative control: spy (not mock) so the real
        // implementation still runs -- proves no StartupIntentPreference
        // value is threaded into the embedded-agent path, which has no
        // parameter to leak one into. Spies on the SERVICE's own `activate`
        // (not `manager.activateEmbeddedAgentWorker`) since Issue #1558's R2
        // moved bulk-restart's classify-and-initiate into
        // `EmbeddedAgentWorkerService.restartIfActive`, which calls the
        // service's `activate` directly rather than going back out through
        // the manager's thin wrapper -- that method's signature is exactly
        // (sessionId, workerId) too, so the same negative control still
        // holds, just observed at the layer where activation now happens.
        const activateSpy = spyOn(manager['embeddedAgentWorkerService'], 'activate');

        // restartAllAgentWorkers awaits deactivate (writes `shutdown` and races
        // the current incarnation's `exited`) then activate, sequentially.
        // Simulating exit synchronously right after issuing the call -- before
        // awaiting it -- resolves that race via the real exit path, matching
        // the "threads the spawnAsUserFn option through" test's pattern above.
        const restartPromise = manager.restartAllAgentWorkers({ kind: 'all' });
        current().simulateExit(0);

        const result = await restartPromise;

        // One deactivate (the original incarnation) + one activate (the fresh
        // incarnation) = a second spawn call.
        expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(2);
        expect(result.restarted).toBe(1);
        expect(result.results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionId: session.id,
              workerId: worker!.id,
              workerType: 'embedded-agent',
              outcome: 'restarted',
            }),
          ]),
        );

        expect(activateSpy).toHaveBeenCalledTimes(1);
        expect(activateSpy.mock.calls[0].length).toBe(2);
        activateSpy.mockRestore();

        // Teardown: deactivate the fresh incarnation so nothing outlives the test.
        const teardown = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
        current().simulateExit(0);
        await teardown;
      });

      it('skips a DORMANT (never-activated) embedded-agent worker rather than restarting it', async () => {
        const { manager, fakeSpawnAsUserFn } = await createManagerWithFakeSpawn();

        // embeddedAgentId (not agentId) makes the session's initial worker
        // itself embedded-agent, so no separate PTY-based agent worker is
        // created alongside it -- restartAllAgentWorkers would otherwise also
        // restart that PTY worker (a real spawn via ptyFactory), which is an
        // orthogonal concern to what these tests assert.
        const session = await manager.createSession(
          { type: 'quick', locationPath: '/test/path', embeddedAgentId: 'stub-def' },
          { createdBy: 'test-user-id' },
        );
        const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
        expect(worker).not.toBeUndefined();

        // Never activated: subprocess stays null.
        const result = await manager.restartAllAgentWorkers({ kind: 'all' });

        expect(fakeSpawnAsUserFn).not.toHaveBeenCalled();
        expect(result.restarted).toBe(0);
        expect(result.skipped).toBe(1);
        expect(result.results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionId: session.id,
              workerId: worker!.id,
              workerType: 'embedded-agent',
              outcome: 'skipped',
            }),
          ]),
        );
      });

      it('skips a DEACTIVATED (previously active, now dormant) embedded-agent worker rather than restarting it', async () => {
        const { manager, fakeSpawnAsUserFn, current } = await createManagerWithFakeSpawn();

        // embeddedAgentId (not agentId) makes the session's initial worker
        // itself embedded-agent, so no separate PTY-based agent worker is
        // created alongside it -- restartAllAgentWorkers would otherwise also
        // restart that PTY worker (a real spawn via ptyFactory), which is an
        // orthogonal concern to what these tests assert.
        const session = await manager.createSession(
          { type: 'quick', locationPath: '/test/path', embeddedAgentId: 'stub-def' },
          { createdBy: 'test-user-id' },
        );
        const worker = session.workers.find((w: Worker) => w.type === 'embedded-agent');
        expect(worker).not.toBeUndefined();

        await manager.activateEmbeddedAgentWorker(session.id, worker!.id);
        expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);

        const deactivatePromise = manager.deactivateEmbeddedAgentWorker(session.id, worker!.id);
        current().simulateExit(0);
        await deactivatePromise;

        const result = await manager.restartAllAgentWorkers({ kind: 'all' });

        // No second spawn: the dormant worker was skipped, not reactivated.
        expect(fakeSpawnAsUserFn).toHaveBeenCalledTimes(1);
        expect(result.restarted).toBe(0);
        expect(result.skipped).toBe(1);
        expect(result.results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionId: session.id,
              workerId: worker!.id,
              workerType: 'embedded-agent',
              outcome: 'skipped',
            }),
          ]),
        );
      });
    });

    describe('scope (operableBy / all) — Issue #1555', () => {
      /**
       * Local helper (not `getSessionManager()`, which has no
       * `sharedAccountLookup` param) mirroring the `module.SessionManager.create(...)`
       * pattern used by the 'isShared wiring (sharedAccountLookup option)'
       * describe block above.
       */
      async function getSessionManagerWithSharedAccountLookup(sharedAccountLookup: {
        isSharedUserId: (userId: string) => boolean;
      }): Promise<SessionManager> {
        const module = await import(`../session-manager.js?v=${++importCounter}`) as typeof import('../session-manager.js');
        return module.SessionManager.create({ sessionRepository: await createTestSessionRepository(),
          userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
          pathExists: mockPathExists,
          jobQueue: testJobQueue,
          agentManager,
          mcpTokenRegistry: new McpTokenRegistry(),
          repositoryLookup: defaultRepositoryLookup,
          repositoryEnvLookup: defaultRepositoryEnvLookup,
          sharedAccountLookup,
        });
      }

      async function createThreeSessions(
        manager: SessionManager,
      ): Promise<{ sessionA: Session; sessionB: Session; sessionShared: Session }> {
        const sessionA = await manager.createSession(
          { type: 'quick', locationPath: '/test/path-a', agentId: 'claude-code' },
          { createdBy: 'user-a' },
        );
        const sessionB = await manager.createSession(
          { type: 'quick', locationPath: '/test/path-b', agentId: 'claude-code' },
          { createdBy: 'user-b' },
        );
        const sessionShared = await manager.createSession(
          { type: 'quick', locationPath: '/test/shared-path', agentId: 'claude-code' },
          { createdBy: 'shared-account-uuid' },
        );
        return { sessionA, sessionB, sessionShared };
      }

      it("scopes to the caller's own session plus a shared-account session, omitting another user's session, in multi-user mode", async () => {
        const originalAuthMode = serverConfig.AUTH_MODE;
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
        try {
          const manager = await getSessionManagerWithSharedAccountLookup({
            isSharedUserId: (userId: string) => userId === 'shared-account-uuid',
          });
          const { sessionA, sessionB, sessionShared } = await createThreeSessions(manager);

          const result = await manager.restartAllAgentWorkers({ kind: 'operableBy', userId: 'user-a' });

          const sessionIds = result.results.map((r: { sessionId: string }) => r.sessionId);
          expect(sessionIds).toContain(sessionA.id);
          expect(sessionIds).toContain(sessionShared.id);
          // Absence, not a `skipped` outcome: user-b's session/worker must
          // not appear in the result at all.
          expect(result.results.some((r: { sessionId: string }) => r.sessionId === sessionB.id)).toBe(false);
        } finally {
          (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
        }
      });

      it("is symmetric for a different caller (user-b): omits user-a's session instead", async () => {
        const originalAuthMode = serverConfig.AUTH_MODE;
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
        try {
          const manager = await getSessionManagerWithSharedAccountLookup({
            isSharedUserId: (userId: string) => userId === 'shared-account-uuid',
          });
          const { sessionA, sessionB, sessionShared } = await createThreeSessions(manager);

          const result = await manager.restartAllAgentWorkers({ kind: 'operableBy', userId: 'user-b' });

          const sessionIds = result.results.map((r: { sessionId: string }) => r.sessionId);
          expect(sessionIds).toContain(sessionB.id);
          expect(sessionIds).toContain(sessionShared.id);
          expect(result.results.some((r: { sessionId: string }) => r.sessionId === sessionA.id)).toBe(false);
        } finally {
          (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
        }
      });

      it("{ kind: 'all' } restarts every session regardless of ownership (sanity check, unaffected by AUTH_MODE)", async () => {
        const originalAuthMode = serverConfig.AUTH_MODE;
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'multi-user';
        try {
          const manager = await getSessionManagerWithSharedAccountLookup({ isSharedUserId: () => false });
          const { sessionA, sessionB, sessionShared } = await createThreeSessions(manager);

          const result = await manager.restartAllAgentWorkers({ kind: 'all' });

          const sessionIds = result.results.map((r: { sessionId: string }) => r.sessionId);
          expect(sessionIds).toContain(sessionA.id);
          expect(sessionIds).toContain(sessionB.id);
          expect(sessionIds).toContain(sessionShared.id);
        } finally {
          (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
        }
      });

      it("AUTH_MODE='none' makes { kind: 'operableBy' } a no-op scope check -- restarts everything regardless of userId", async () => {
        const originalAuthMode = serverConfig.AUTH_MODE;
        (serverConfig as { AUTH_MODE: string }).AUTH_MODE = 'none';
        try {
          const manager = await getSessionManagerWithSharedAccountLookup({ isSharedUserId: () => false });
          const { sessionA, sessionB, sessionShared } = await createThreeSessions(manager);

          const result = await manager.restartAllAgentWorkers({ kind: 'operableBy', userId: 'user-a' });

          const sessionIds = result.results.map((r: { sessionId: string }) => r.sessionId);
          expect(sessionIds).toContain(sessionA.id);
          expect(sessionIds).toContain(sessionB.id);
          expect(sessionIds).toContain(sessionShared.id);
        } finally {
          (serverConfig as { AUTH_MODE: string }).AUTH_MODE = originalAuthMode;
        }
      });
    });
  });

  describe('registerPauseParticipant', () => {
    async function createWorktreeSession(manager: Awaited<ReturnType<typeof getSessionManager>>) {
      return manager.createSession({
        type: 'worktree',
        locationPath: '/test/path',
        repositoryId: 'repo-1',
        worktreeId: 'feature-branch',
        agentId: 'claude-code',
      });
    }

    it('suspends on pause and resumes on resume with the session id, in registration order', async () => {
      const manager = await getSessionManager();
      const calls: string[] = [];
      for (const name of ['first', 'second']) {
        manager.registerPauseParticipant(name, {
          suspend: (id) => { calls.push(`suspend:${name}:${id}`); },
          resume: (id) => { calls.push(`resume:${name}:${id}`); },
        });
      }
      expect(manager.listPauseParticipants()).toEqual(['first', 'second']);
      const session = await createWorktreeSession(manager);

      await manager.pauseSession(session.id, 'user');
      expect(calls).toEqual([`suspend:first:${session.id}`, `suspend:second:${session.id}`]);

      await manager.resumeSession(session.id);
      // The re-arm runs behind the (void-forwarded) deferred-notification flush.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.slice(2)).toEqual([`resume:first:${session.id}`, `resume:second:${session.id}`]);
    });

    it('throws when a participant name is registered twice', async () => {
      const manager = await getSessionManager();
      const participant = { suspend: () => {}, resume: () => {} };
      manager.registerPauseParticipant('timer', participant);

      expect(() => manager.registerPauseParticipant('timer', participant)).toThrow(/already registered: timer/);
      expect(manager.listPauseParticipants()).toEqual(['timer']);
    });

    it('pauses and resumes without participants registered', async () => {
      const manager = await getSessionManager();
      const session = await createWorktreeSession(manager);

      await expect(manager.pauseSession(session.id, 'user')).resolves.toEqual({ paused: true });
      await expect(manager.resumeSession(session.id)).resolves.not.toBeNull();
    });
  });

  describe('setConditionalWakeupCleanupCallback', () => {
    it('should set and invoke conditional wakeup cleanup callback', async () => {
      const manager = await getSessionManager();

      // Mock cleanup callback
      const cleanupCallback = mock(async () => {});
      manager.setConditionalWakeupCleanupCallback(cleanupCallback);

      // Create and delete a session to trigger cleanup
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.deleteSession(session.id);

      // Verify callback was invoked with correct sessionId
      expect(cleanupCallback).toHaveBeenCalledTimes(1);
      expect(cleanupCallback).toHaveBeenCalledWith(session.id);
    });

    it('should handle missing conditional wakeup cleanup callback gracefully', async () => {
      const manager = await getSessionManager();

      // Do not set a cleanup callback
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      // Should not throw when no callback is set
      await expect(manager.deleteSession(session.id)).resolves.toBe(true);
    });

    it('should replace previously set conditional wakeup cleanup callback', async () => {
      const manager = await getSessionManager();

      const firstCallback = mock(async () => {});
      const secondCallback = mock(async () => {});

      // Set first callback
      manager.setConditionalWakeupCleanupCallback(firstCallback);

      // Replace with second callback
      manager.setConditionalWakeupCleanupCallback(secondCallback);

      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      await manager.deleteSession(session.id);

      // Only second callback should be invoked
      expect(firstCallback).not.toHaveBeenCalled();
      expect(secondCallback).toHaveBeenCalledTimes(1);
      expect(secondCallback).toHaveBeenCalledWith(session.id);
    });
  });

  describe('deleteMemo (Issue #1569)', () => {
    it('fires onMemoUpdated with an empty string and removes a previously-written memo', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const onMemoUpdated = mock((_sessionId: string, _content: string) => {});
      manager.setSessionLifecycleCallbacks({ onMemoUpdated });

      await manager.writeMemo(session.id, 'some content');
      expect(await manager.readMemo(session.id)).toBe('some content');
      onMemoUpdated.mockClear();

      await manager.deleteMemo(session.id);

      expect(onMemoUpdated).toHaveBeenCalledTimes(1);
      expect(onMemoUpdated).toHaveBeenCalledWith(session.id, '');
      expect(await manager.readMemo(session.id)).toBeNull();
    });

    it('tolerates a session that never had a memo written -- resolves and still fires onMemoUpdated', async () => {
      const manager = await getSessionManager();
      const session = await manager.createSession({
        type: 'quick',
        locationPath: '/test/path',
        agentId: 'claude-code',
      });

      const onMemoUpdated = mock((_sessionId: string, _content: string) => {});
      manager.setSessionLifecycleCallbacks({ onMemoUpdated });

      await expect(manager.deleteMemo(session.id)).resolves.toBeUndefined();

      expect(onMemoUpdated).toHaveBeenCalledTimes(1);
      expect(onMemoUpdated).toHaveBeenCalledWith(session.id, '');
      expect(await manager.readMemo(session.id)).toBeNull();
    });

    it('throws for an unknown sessionId, matching writeMemo\'s existing not-found contract', async () => {
      const manager = await getSessionManager();

      await expect(manager.deleteMemo('does-not-exist')).rejects.toThrow(
        'Session not found: does-not-exist'
      );
    });
  });

  describe('worktree session on a bare source repository (no main-worktree session)', () => {
    const BARE_REPO_DIR = '/test/repos/bare-repo';
    const BARE_MESSAGE = 'a bare source repository has no working tree; open a session on a worktree';

    beforeEach(() => {
      // PTY spawn asserts the cwd exists.
      for (const dir of [BARE_REPO_DIR, `${BARE_REPO_DIR}/worktrees/x`, '/test/worktrees/wt-001-abcd']) {
        fs.mkdirSync(dir, { recursive: true });
      }
    });

    function envLookupFor(repoPath: string) {
      return makeRepositoryEnvLookup({ mapping: { 'repo-1': { name: 'bare-repo', path: repoPath } } });
    }

    function worktreeRequest(locationPath: string): CreateSessionRequest {
      return {
        type: 'worktree',
        locationPath,
        repositoryId: 'repo-1',
        worktreeId: 'main',
        agentId: 'claude-code',
      };
    }

    function markBare(bare: boolean) {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({
        gitDir: bare ? repoPath : `${repoPath}/.git`,
        bare,
      }));
    }

    it('bare: a session whose location is the bare directory itself is refused (400) and nothing is persisted', async () => {
      markBare(true);
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      const error = await manager.createSession(worktreeRequest(BARE_REPO_DIR)).then(() => null, (e: unknown) => e);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe(BARE_MESSAGE);
      expect((error as ValidationError).statusCode).toBe(400);
      expect(await manager.getSessionRepository().findAll()).toHaveLength(0);
    });

    it('bare: a differently spelled path to the same directory (trailing slash) is refused too', async () => {
      markBare(true);
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      await expect(manager.createSession(worktreeRequest(`${BARE_REPO_DIR}/`))).rejects.toThrow(BARE_MESSAGE);
    });

    it('bare: a linked worktree path is accepted', async () => {
      markBare(true);
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      const session = await manager.createSession(worktreeRequest('/test/worktrees/wt-001-abcd'));

      expect(session.type).toBe('worktree');
      expect(session.locationPath).toBe('/test/worktrees/wt-001-abcd');
    });

    it('bare: a path merely nested under the bare directory is not the bare directory and is not refused', async () => {
      markBare(true);
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      const session = await manager.createSession(worktreeRequest(`${BARE_REPO_DIR}/worktrees/x`));

      expect(session.locationPath).toBe(`${BARE_REPO_DIR}/worktrees/x`);
    });

    it('non-bare control: a session on the repository path itself (the main worktree) is still accepted', async () => {
      markBare(false);
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      const session = await manager.createSession(worktreeRequest(BARE_REPO_DIR));

      expect(session.type).toBe('worktree');
      expect(session.locationPath).toBe(BARE_REPO_DIR);
    });

    it('non-bare control: a path different from the repository path never asks git about bareness', async () => {
      markBare(false);
      mockGit.resolveGitDir.mockClear();
      const manager = await getSessionManager({ repositoryEnvLookup: envLookupFor(BARE_REPO_DIR) });

      await manager.createSession(worktreeRequest('/test/worktrees/wt-001-abcd'));

      expect(mockGit.resolveGitDir).not.toHaveBeenCalled();
    });
  });

  describe('quick session at a bare repository root', () => {
    const BARE_DIR = '/test/quick/bare-repo';
    const LINKED_WORKTREE_DIR = '/test/quick/bare-repo-wt';
    const NON_BARE_DIR = '/test/quick/plain-repo';
    const PLAIN_DIR = '/test/quick/plain-dir';
    const BARE_MESSAGE = 'a bare source repository has no working tree; open a session on a worktree';

    beforeEach(() => {
      for (const dir of [BARE_DIR, LINKED_WORKTREE_DIR, NON_BARE_DIR, PLAIN_DIR]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Only the bare repository's own root is a bare root; its linked worktree,
      // an ordinary repository and a plain directory are not.
      mockGit.isBareRepositoryRoot.mockImplementation(async (dir: string) => dir === BARE_DIR);
    });

    function quickRequest(locationPath: string): CreateSessionRequest {
      return { type: 'quick', locationPath, agentId: 'claude-code' };
    }

    it('refuses a quick session located at a bare repository root (400) and persists nothing', async () => {
      const manager = await getSessionManager();

      const error = await manager.createSession(quickRequest(BARE_DIR)).then(() => null, (e: unknown) => e);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe(BARE_MESSAGE);
      expect((error as ValidationError).statusCode).toBe(400);
      expect(await manager.getSessionRepository().findAll()).toHaveLength(0);
    });

    it('accepts a quick session in a linked worktree of that bare repository', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession(quickRequest(LINKED_WORKTREE_DIR));

      expect(session.type).toBe('quick');
      expect(session.locationPath).toBe(LINKED_WORKTREE_DIR);
    });

    it('accepts a quick session at a non-bare repository root', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession(quickRequest(NON_BARE_DIR));

      expect(session.locationPath).toBe(NON_BARE_DIR);
    });

    it('accepts a quick session in a plain directory', async () => {
      const manager = await getSessionManager();

      const session = await manager.createSession(quickRequest(PLAIN_DIR));

      expect(session.locationPath).toBe(PLAIN_DIR);
    });
  });
});

/**
 * Transcript Restore R1 (#1410): `getEmbeddedAgentRestoreInfo` is a pure
 * delegation to `EmbeddedAgentWorkerService.getRestoreInfo`, so what R1
 * changed about it is not behaviour but its RETURN TYPE, which previously
 * did not mention `sdkResumed`.
 *
 * That omission is not cosmetic. The value flows through this method to
 * routes.ts, which spreads it onto the wire; a narrower annotation here means
 * every consumer is typed as if the field does not exist, and the next person
 * to build the payload field-by-field instead of spreading drops it without a
 * compile error. Pinned at the type level because that is the layer that
 * changed -- a runtime test would pass against the old annotation too.
 */
describe('SessionManager.getEmbeddedAgentRestoreInfo return type (R1, #1410)', () => {
  it('exposes sdkResumed as an optional boolean', () => {
    type Info = NonNullable<ReturnType<SessionManager['getEmbeddedAgentRestoreInfo']>>;
    // Fails to compile if `sdkResumed` is missing from the annotation, or is
    // required rather than optional (absence is a real wire state).
    const withField: Info = { epoch: 1, restoredMessageCount: 2, repairedToolCallIds: [], completed: true, sdkResumed: false };
    const withoutField: Info = { epoch: 1, restoredMessageCount: 2, repairedToolCallIds: [], completed: true };
    expect(withField.sdkResumed).toBe(false);
    expect(withoutField.sdkResumed).toBeUndefined();
  });

  it('#1449: also covers the FAILURE union member at the type level', () => {
    type Info = NonNullable<ReturnType<SessionManager['getEmbeddedAgentRestoreInfo']>>;
    // Fails to compile if the return-type annotation drops the #1449
    // failure member, or if `sdkResumed` on that member stops being
    // optional -- same pattern as the sibling success-member pin above.
    const failedInfo: Info = { epoch: 1, failed: true, sdkResumed: false };
    const failedInfoNoResume: Info = { epoch: 1, failed: true };
    expect(failedInfo.failed).toBe(true);
    expect(failedInfo.sdkResumed).toBe(false);
    expect(failedInfoNoResume.failed).toBe(true);
    expect('sdkResumed' in failedInfoNoResume).toBe(false);
  });
});

describe('composeEmbeddedAgentDeliveryText (#1570)', () => {
  it('returns content unchanged when there are no attached files', () => {
    expect(composeEmbeddedAgentDeliveryText('hello', [], true)).toBe('hello');
  });

  it('returns empty content unchanged when there are no attached files', () => {
    expect(composeEmbeddedAgentDeliveryText('', [], true)).toBe('');
  });

  it('appends a labelled block for a single non-image attached file', () => {
    expect(
      composeEmbeddedAgentDeliveryText('hello', [{ path: '/tmp/foo.txt', mimeType: 'text/plain' }], false),
    ).toBe('hello\n\nAttached files:\n- /tmp/foo.txt');
  });

  it('appends a labelled block with one line per attached file, for 3 non-image files', () => {
    expect(
      composeEmbeddedAgentDeliveryText(
        'hello',
        [
          { path: '/tmp/a.txt', mimeType: 'text/plain' },
          { path: '/tmp/b.csv', mimeType: 'text/csv' },
          { path: '/tmp/c.pdf', mimeType: 'application/pdf' },
        ],
        false,
      ),
    ).toBe('hello\n\nAttached files:\n- /tmp/a.txt\n- /tmp/b.csv\n- /tmp/c.pdf');
  });

  it('emits only the labelled block, with no leading blank content, when content is empty but files are present', () => {
    expect(
      composeEmbeddedAgentDeliveryText('', [{ path: '/tmp/foo.txt', mimeType: 'text/plain' }], true),
    ).toBe('Attached files:\n- /tmp/foo.txt');
  });

  // Issue #1630: an image-mime attachment's path must never reach the
  // delivered text when the destination cannot see images -- a visible path
  // plus Bash/run_process access invited the model to go investigate the
  // file itself instead of accepting attachment-content.ts's
  // CANNOT_VIEW_IMAGES_NOTE.
  describe('image-mime path omission (Issue #1630)', () => {
    it('omits an image-mime path but keeps a non-image path when supportsImages is false', () => {
      expect(
        composeEmbeddedAgentDeliveryText(
          'hello',
          [
            { path: '/tmp/photo.png', mimeType: 'image/png' },
            { path: '/tmp/notes.txt', mimeType: 'text/plain' },
          ],
          false,
        ),
      ).toBe('hello\n\nAttached files:\n- /tmp/notes.txt');
    });

    it('keeps an image-mime path when supportsImages is true', () => {
      expect(
        composeEmbeddedAgentDeliveryText(
          'hello',
          [
            { path: '/tmp/photo.png', mimeType: 'image/png' },
            { path: '/tmp/notes.txt', mimeType: 'text/plain' },
          ],
          true,
        ),
      ).toBe('hello\n\nAttached files:\n- /tmp/photo.png\n- /tmp/notes.txt');
    });

    it('returns content unchanged (boundary: all attachments are image-mime) when supportsImages is false', () => {
      expect(
        composeEmbeddedAgentDeliveryText(
          'hello',
          [
            { path: '/tmp/a.png', mimeType: 'image/png' },
            { path: '/tmp/b.jpg', mimeType: 'image/jpeg' },
          ],
          false,
        ),
      ).toBe('hello');
    });
  });
});
