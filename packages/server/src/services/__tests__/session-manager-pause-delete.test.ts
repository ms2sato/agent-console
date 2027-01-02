/**
 * Topic-split test for `SessionManager`: a pause and a deletion of the same
 * session never run at the same time (Issue #2476). Uses the SQLite session
 * repository, because what is left in the row is the thing under test.
 *
 * Measured reach, one guard broken at a time (failing tests named):
 * - no `isPausing` check at the lock acquire: both "refuses ... issued during
 *   the pause command", both "refuses the removal of a ... worktree", "releases
 *   the lock it took ...", "refuses the deletion lock ...", "reports the refusal
 *   through the async job's failure broadcast";
 * - `pauseSession` not reading the lock holder: "refuses a pause issued while
 *   the worktree is being removed";
 * - `pauseSession` not reading `isDeleting`: "refuses a pause while a deletion
 *   runs without the lock". Every production caller takes the lock first;
 * - the worktree removal not releasing on a pausing session: "releases the lock
 *   it took ...";
 * - the worktree removal not turning `SessionPausingError` into a refusal: both
 *   "refuses the removal of a ... worktree", "releases the lock it took ...".
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { mockProcess, resetProcessMock } from '../../__tests__/utils/mock-process-helper.js';
import { resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';
import { createMockPtyFactory } from '../../__tests__/utils/mock-pty.js';
import { defaultRepositoryLookup, makeRepositoryEnvLookup } from '../../__tests__/utils/repository-lookup-mock.js';
import { initializeDatabase, closeDatabase, getDatabase } from '../../database/connection.js';
import { JobQueue } from '../../jobs/index.js';
import { AgentManager } from '../agent-manager.js';
import { SqliteAgentRepository } from '../../repositories/sqlite-agent-repository.js';
import { SqliteSessionRepository } from '../../repositories/sqlite-session-repository.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SessionDeletingError, SessionPausingError } from '../../lib/errors.js';
import type { SessionManager } from '../session-manager.js';
import type { PauseOrigin } from '../../repositories/persisted-types.js';
import type { AppServerMessage, WorktreeDeletePayload } from '@agent-console/shared';
import { getRepositoriesDir } from '../../lib/config.js';
import { deleteWorktree, type DeleteWorktreeDeps } from '../worktree-deletion-service.js';
import { registerWorktreeDeleteJobHandler } from '../../jobs/worktree-delete-job-handler.js';

const TEST_CONFIG_DIR = '/test/config';
const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
let sessionRepository: SqliteSessionRepository;
let jobQueue: JobQueue;
let importCounter = 0;

describe('SessionManager: a pause and a deletion of one session', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({
      [`${TEST_CONFIG_DIR}/.keep`]: '',
      // A session's directory has to exist for its worker to spawn.
      [`${TEST_CONFIG_DIR}/repositories/test-repo/worktrees/feature/.keep`]: '',
    });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    await initializeDatabase(':memory:');
    resetProcessMock();
    mockProcess.markAlive(process.pid);
    ptyFactory.reset();
    resetGitMocks();
    agentManager = await AgentManager.create(new SqliteAgentRepository(getDatabase()));
    sessionRepository = new SqliteSessionRepository(getDatabase());
    jobQueue = new JobQueue(getDatabase());
  });

  afterEach(async () => {
    await jobQueue.stop();
    await closeDatabase();
    cleanupMemfs();
    delete process.env.AGENT_CONSOLE_HOME;
  });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  async function createManager(options: Partial<Parameters<typeof SessionManager.create>[0]> = {}) {
    const module = (await import(`../session-manager.js?v=pause-delete-${++importCounter}`)) as typeof import('../session-manager.js');
    return module.SessionManager.create({
      sessionRepository,
      db: getDatabase(),
      jobQueue,
      userMode: new SingleUserMode(ptyFactory.provider, { id: 'test-user-id', username: 'testuser', homeDir: '/home/testuser' }),
      pathExists: async () => true,
      agentManager,
      mcpTokenRegistry: new McpTokenRegistry(),
      repositoryLookup: defaultRepositoryLookup,
      repositoryEnvLookup: makeRepositoryEnvLookup({
        mapping: () => ({ name: 'test-repo', path: '/test/repo', pauseCommand: 'stop' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      executeHookCommand: async () => ({ success: true }),
      ...options,
    });
  }

  type Manager = Awaited<ReturnType<typeof createManager>>;

  function createSession(manager: Manager, locationPath = '/test/path') {
    return manager.createSession({
      type: 'worktree',
      locationPath,
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      agentId: 'claude-code',
    });
  }

  /** Records the sockets the clients would be told about. */
  function watchSockets(manager: Manager) {
    const notifySessionDeleted = mock((_sessionId: string) => {});
    manager.setWebSocketCallbacks({
      notifySessionDeleted,
      notifySessionPaused: mock((_sessionId: string) => {}),
      broadcastToApp: mock(() => {}),
      stopWorkerWatching: mock(() => {}),
    });
    return { notifySessionDeleted };
  }

  const sessionRow = (sessionId: string) =>
    getDatabase().selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();

  const jobRows = () => getDatabase().selectFrom('jobs').selectAll().execute();

  const outcomeOf = (operation: Promise<unknown>) =>
    operation.then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );

  /** No in-flight pause or deletion, and the lifecycle lock is free. */
  function expectNothingHeld(manager: Manager, sessionId: string) {
    expect(manager.isPausing(sessionId)).toBe(false);
    expect(manager.isDeleting(sessionId)).toBe(false);
    expect(manager.acquireSessionLifecycleLock(sessionId)).toBe(true);
    manager.releaseSessionLifecycleLock(sessionId);
  }

  // Failed on unmodified main (580daaa7): the deletion answered true, told the
  // sockets the session was deleted and enqueued its cleanup job, and the
  // pause's save then left a paused row.
  for (const method of ['deleteSession', 'forceDeleteSession'] as const) {
    it(`refuses ${method} issued during the pause command, and deletes once the pause is over`, async () => {
      const entered = gate();
      const released = gate();
      const manager = await createManager({
        executeHookCommand: async () => {
          entered.open();
          await released.opened;
          return { success: true };
        },
      });
      const session = await createSession(manager);
      const sockets = watchSockets(manager);

      const pausing = manager.pauseSession(session.id, 'user');
      await entered.opened;
      const refused = await outcomeOf(manager[method](session.id));
      released.open();
      const paused = await pausing;

      expect(refused.error).toBeInstanceOf(SessionPausingError);
      expect(sockets.notifySessionDeleted).not.toHaveBeenCalled();
      expect(await jobRows()).toHaveLength(0);
      expect(paused.paused).toBe(true);
      expect((await sessionRow(session.id))?.paused_at).not.toBeNull();
      expectNothingHeld(manager, session.id);

      // A paused session is not in memory, so only the force deletion reaches it.
      expect(await manager.forceDeleteSession(session.id)).toBe(true);
      expect(await sessionRow(session.id)).toBeUndefined();
      expectNothingHeld(manager, session.id);
    });
  }

  // Failed on unmodified main (580daaa7): the pause returned `paused: true`,
  // ran the pause command and wrote a paused row for a session being deleted.
  it('refuses a pause issued while a deletion is in flight, and the deletion completes', async () => {
    const entered = gate();
    const released = gate();
    let pauseCommands = 0;
    const manager = await createManager({
      executeHookCommand: async () => {
        pauseCommands++;
        return { success: true };
      },
      sweepOrphanProcessesImpl: (async () => {
        entered.open();
        await released.opened;
      }) as never,
    });
    const session = await createSession(manager);

    const deleting = manager.deleteSession(session.id);
    await entered.opened;
    const refused = await outcomeOf(manager.pauseSession(session.id, 'user'));
    const rowWhileDeleting = await sessionRow(session.id);
    released.open();

    expect(await deleting).toBe(true);
    expect(refused.error).toBeInstanceOf(SessionDeletingError);
    expect(pauseCommands).toBe(0);
    expect(rowWhileDeleting?.paused_at).toBeNull();
    expect(await sessionRow(session.id)).toBeUndefined();
    expectNothingHeld(manager, session.id);
  });

  // Passes on unmodified main (580daaa7): a paused session was never in memory
  // for `deleteSession` to find. Pinned because a re-issued deletion has to go
  // through `forceDeleteSession`.
  it('deleteSession still answers false for a paused session', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    await manager.pauseSession(session.id, 'user');

    expect(await manager.deleteSession(session.id)).toBe(false);
    expect(await sessionRow(session.id)).toBeDefined();
    expectNothingHeld(manager, session.id);
  });

  // Passes on unmodified main (580daaa7): a failed deletion already released
  // everything. Pinned so the new refusals cannot outlive the deletion.
  it('can pause a session whose deletion failed and was rolled back', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const deleteRow = spyOn(sessionRepository, 'delete').mockImplementationOnce(async () => {
      throw new Error('disk full');
    });

    await expect(manager.deleteSession(session.id)).rejects.toThrow('disk full');
    deleteRow.mockRestore();
    expectNothingHeld(manager, session.id);

    expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);
    expectNothingHeld(manager, session.id);
  });

  // Passes on unmodified main (580daaa7): joining is unchanged. It cannot
  // fail there, because the new refusals must not apply to a second deletion.
  it('lets a second deletion join the one in flight', async () => {
    const entered = gate();
    const released = gate();
    const manager = await createManager({
      sweepOrphanProcessesImpl: (async () => {
        entered.open();
        await released.opened;
      }) as never,
    });
    const session = await createSession(manager);

    const first = manager.deleteSession(session.id);
    await entered.opened;
    const second = manager.deleteSession(session.id);
    released.open();

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expectNothingHeld(manager, session.id);
  });

  // Passes on unmodified main (580daaa7): a conversion pauses while it holds
  // the lock itself, and that must stay allowed.
  it('lets the holder of a conversion lock pause the session', async () => {
    const manager = await createManager();
    const session = await createSession(manager);

    expect(manager.acquireSessionLifecycleLock(session.id, 'conversion')).toBe(true);
    expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);
    manager.releaseSessionLifecycleLock(session.id);
    expectNothingHeld(manager, session.id);
  });

  // `forceDeleteSessionAsDeletionLockHolder` relies on its caller to hold the
  // lock and nothing enforces that, so `pauseSession` also reads `isDeleting`.
  // Failed on unmodified main (580daaa7): the pause was not refused.
  it('refuses a pause while a deletion runs without the lock', async () => {
    const entered = gate();
    const released = gate();
    const manager = await createManager({
      sweepOrphanProcessesImpl: (async () => {
        entered.open();
        await released.opened;
      }) as never,
    });
    const session = await createSession(manager);

    const deleting = manager.forceDeleteSessionAsDeletionLockHolder(session.id);
    await entered.opened;
    const refused = await outcomeOf(manager.pauseSession(session.id, 'user'));
    released.open();

    expect(await deleting).toBe(true);
    expect(refused.error).toBeInstanceOf(SessionDeletingError);
    expectNothingHeld(manager, session.id);
  });

  describe('a pause that joins one in flight', () => {
    /** A pause by `first`, held at its pause command until `finish` is called. */
    async function pauseInFlight(first: PauseOrigin, options: Parameters<typeof createManager>[0] = {}) {
      const entered = gate();
      const released = gate();
      const manager = await createManager({
        executeHookCommand: async () => {
          entered.open();
          await released.opened;
          return { success: true };
        },
        ...options,
      });
      const session = await createSession(manager);
      const pausing = manager.pauseSession(session.id, first);
      await entered.opened;
      return { manager, sessionId: session.id, pausing, finish: released.open };
    }

    for (const [first, joiners, stands] of [
      ['server', ['user'], 'user'],
      ['server', ['agent'], 'agent'],
      ['server', ['server'], 'server'],
      ['agent', ['user'], 'user'],
      ['agent', ['server'], 'agent'],
      ['user', ['agent'], 'user'],
      ['user', ['server'], 'user'],
      ['server', ['agent', 'user'], 'user'],
      ['server', ['user', 'agent'], 'user'],
    ] as const) {
      it(`records ${stands} when ${joiners.join(' then ')} joins a pause by ${first}`, async () => {
        const p = await pauseInFlight(first);
        const joined = joiners.map((origin) => p.manager.pauseSession(p.sessionId, origin));
        p.finish();

        // The row says it by the time any of them is answered, the first caller included.
        await p.pausing;
        const atFirst = await sessionRow(p.sessionId);
        await Promise.all(joined);

        expect(atFirst?.paused_origin).toBe(stands);
        expect((await sessionRow(p.sessionId))?.paused_origin).toBe(stands);
        expect((await sessionRow(p.sessionId))?.paused_at).toBe(atFirst?.paused_at);
        expectNothingHeld(p.manager, p.sessionId);
      });
    }

    it('writes nothing about a joiner when the pause fails', async () => {
      const p = await pauseInFlight('server');
      const save = spyOn(sessionRepository, 'save').mockRejectedValue(new Error('disk full'));
      const write = spyOn(sessionRepository, 'setPauseOrigin');
      const joined = outcomeOf(p.manager.pauseSession(p.sessionId, 'user'));
      p.finish();

      expect((await outcomeOf(p.pausing)).error).toBeInstanceOf(Error);
      expect((await joined).error).toBeInstanceOf(Error);
      expect(write).not.toHaveBeenCalled();
      expect((await sessionRow(p.sessionId))?.paused_origin).toBeNull();
      save.mockRestore();
    });
  });

  describe('worktree removal', () => {
    const repoPath = () => `${getRepositoriesDir()}/test-repo`;
    const worktreePath = () => `${getRepositoriesDir()}/test-repo/worktrees/feature`;

    /** A pause command that is held for the first pause issued after `hold()`. */
    function heldPauseCommand() {
      const entered = gate();
      const released = gate();
      let holding = false;
      return {
        executeHookCommand: async () => {
          if (holding) {
            holding = false;
            entered.open();
            await released.opened;
          }
          return { success: true };
        },
        start: async <T>(pause: () => Promise<T>) => {
          holding = true;
          const pausing = pause();
          await entered.opened;
          return { pausing, release: released.open };
        },
      };
    }

    // The worktree service is stubbed: `removeWorktree` not having been called
    // stands for the directory and the branch still existing.
    function removalDeps(manager: Manager, options: { onRemove?: () => Promise<void>; registered?: boolean } = {}) {
      const worktreeService = {
        isWorktreeOf: mock(async () => true),
        listWorktrees: mock(async () => ({
          worktrees: [{ path: worktreePath(), branch: 'feature', isMain: false, repositoryId: 'repo-1', index: 1 }],
          pathStatus: 'ok' as const,
        })),
        executeHookCommand: mock(async () => ({ success: true })),
        removeWorktree: mock(async () => {
          await options.onRemove?.();
          return { success: true };
        }),
        removeOrphanedWorktree: mock(async () => {}),
      } satisfies DeleteWorktreeDeps['worktreeService'];
      const deps: DeleteWorktreeDeps = {
        worktreeService,
        sessionManager: manager,
        repositoryManager: {
          getRepository: () =>
            options.registered === false
              ? undefined
              : { name: 'test-repo', path: repoPath(), cleanupCommand: 'clean' },
        },
        findOpenPullRequest: async () => null,
        getCurrentBranch: async () => 'feature',
      };
      return { deps, worktreeService };
    }

    const remove = (deps: DeleteWorktreeDeps) =>
      deleteWorktree({ repoId: 'repo-1', worktreePath: worktreePath(), force: true }, deps);

    // `deleteWorktree` is the one path behind the MCP tool, the REST route and
    // the async job. Failed on unmodified main (580daaa7): the removal
    // succeeded and the pause's save left a paused row. With the repository
    // unregistered (the orphan cleanup path) it failed the same way.
    for (const registered of [true, false]) {
      it(`refuses the removal of a ${registered ? 'registered' : 'orphaned'} worktree while a pause is in flight, then removes it`, async () => {
        const pauseCommand = heldPauseCommand();
        const manager = await createManager({ executeHookCommand: pauseCommand.executeHookCommand });
        const session = await createSession(manager, worktreePath());
        const { deps, worktreeService } = removalDeps(manager, { registered });
        const killWorkers = spyOn(manager, 'killSessionWorkers');

        const { pausing, release } = await pauseCommand.start(() => manager.pauseSession(session.id, 'user'));
        const refused = await remove(deps);
        release();

        expect((await pausing).paused).toBe(true);
        expect(refused).toEqual({
          success: false,
          errorType: 'conflict',
          error: new SessionPausingError(session.id).message,
        });
        expect(worktreeService.executeHookCommand).not.toHaveBeenCalled();
        expect(killWorkers).not.toHaveBeenCalled();
        expect(worktreeService.removeWorktree).not.toHaveBeenCalled();
        expect(worktreeService.removeOrphanedWorktree).not.toHaveBeenCalled();
        expect((await sessionRow(session.id))?.paused_at).not.toBeNull();
        expectNothingHeld(manager, session.id);

        expect((await remove(deps)).success).toBe(true);
        expect(await sessionRow(session.id)).toBeUndefined();
        expectNothingHeld(manager, session.id);
      });
    }

    // Failed on unmodified main (580daaa7): the removal succeeded.
    it('releases the lock it took for the first session when the second one is pausing', async () => {
      const pauseCommand = heldPauseCommand();
      const manager = await createManager({ executeHookCommand: pauseCommand.executeHookCommand });
      const first = await createSession(manager, worktreePath());
      const second = await createSession(manager, worktreePath());
      const { deps, worktreeService } = removalDeps(manager);
      const acquire = spyOn(manager, 'acquireSessionDeletionLock');
      const killWorkers = spyOn(manager, 'killSessionWorkers');

      const { pausing, release } = await pauseCommand.start(() => manager.pauseSession(second.id, 'user'));
      const refused = await remove(deps);

      expect(refused.errorType).toBe('conflict');
      // The first session's lock was really taken before the refusal.
      expect(acquire.mock.calls.map(([id]) => id)).toEqual([first.id, second.id]);
      expectNothingHeld(manager, first.id);
      expect(worktreeService.executeHookCommand).not.toHaveBeenCalled();
      expect(killWorkers).not.toHaveBeenCalled();
      expect(worktreeService.removeWorktree).not.toHaveBeenCalled();
      expect(manager.getSession(first.id)).toBeDefined();

      release();
      await pausing;
      expectNothingHeld(manager, second.id);
    });

    // Failed on unmodified main (580daaa7): the lock was taken.
    it('refuses the deletion lock while a pause is in flight', async () => {
      const pauseCommand = heldPauseCommand();
      const manager = await createManager({ executeHookCommand: pauseCommand.executeHookCommand });
      const session = await createSession(manager);

      const { pausing, release } = await pauseCommand.start(() => manager.pauseSession(session.id, 'user'));
      expect(() => manager.acquireSessionDeletionLock(session.id)).toThrow(SessionPausingError);
      release();
      await pausing;
      expectNothingHeld(manager, session.id);
    });

    // Failed on unmodified main (580daaa7): the pause returned `paused: true`
    // while the removal held only the deletion lock.
    it('refuses a pause issued while the worktree is being removed', async () => {
      const entered = gate();
      const released = gate();
      const manager = await createManager();
      const session = await createSession(manager, worktreePath());
      const { deps } = removalDeps(manager, {
        onRemove: async () => {
          entered.open();
          await released.opened;
        },
      });

      const removing = remove(deps);
      await entered.opened;
      expect(manager.isDeleting(session.id)).toBe(false);
      const refused = await outcomeOf(manager.pauseSession(session.id, 'user'));
      released.open();

      expect((await removing).success).toBe(true);
      expect(refused.error).toBeInstanceOf(SessionDeletingError);
      expect(await sessionRow(session.id)).toBeUndefined();
      expectNothingHeld(manager, session.id);
    });

    // Failed on unmodified main (580daaa7): the job completed and broadcast
    // `worktree-deletion-completed`.
    it('reports the refusal through the async job\'s failure broadcast', async () => {
      const pauseCommand = heldPauseCommand();
      const manager = await createManager({ executeHookCommand: pauseCommand.executeHookCommand });
      const session = await createSession(manager, worktreePath());
      const { deps } = removalDeps(manager);
      const broadcasts: AppServerMessage[] = [];
      const register = spyOn(jobQueue, 'registerHandler');
      registerWorktreeDeleteJobHandler(jobQueue, { deletionDeps: deps, broadcastToApp: (msg) => broadcasts.push(msg) });
      const handler = register.mock.calls[0]![1] as (payload: WorktreeDeletePayload) => Promise<void>;

      const { pausing, release } = await pauseCommand.start(() => manager.pauseSession(session.id, 'user'));
      const job = await outcomeOf(
        handler({ jobId: 'task-1', repoId: 'repo-1', worktreePath: worktreePath(), force: true, requestUsername: null }),
      );
      release();
      await pausing;

      expect(job.error).toBeInstanceOf(Error);
      expect(broadcasts).toEqual([
        {
          type: 'worktree-deletion-failed',
          taskId: 'task-1',
          sessionIds: [],
          error: new SessionPausingError(session.id).message,
        },
      ]);
    });
  });
});
