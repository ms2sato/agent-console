/**
 * Topic-split test for `SessionManager`: saves of a session that race with its
 * deletion (Issue #2480). Uses the SQLite session repository, because whether
 * the row exists afterwards is the thing under test.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { Session } from '@agent-console/shared';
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
import { EmbeddedAgentWorkerService } from '../embedded-agent-worker-service.js';
import { WorkerLifecycleManager } from '../worker-lifecycle-manager.js';
import { InterSessionMessageService } from '../inter-session-message-service.js';
import { WorkerOutputFileManager } from '../../lib/worker-output-file.js';
import { SingleUserMode } from '../user-mode.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SessionDeletingError } from '../../lib/errors.js';
import type { SessionLifecycleCallbacks } from '../session-lifecycle-types.js';
import type { SessionManager } from '../session-manager.js';
import type { PersistedSession } from '../../repositories/persisted-types.js';

const TEST_CONFIG_DIR = '/test/config';
const EMBEDDED_DEF = {
  id: 'stub-embedded-agent',
  name: 'Stub Model',
  engine: 'openai-api' as const,
  isBuiltIn: false,
  provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' },
  createdBy: 'test-user-id',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};
const ptyFactory = createMockPtyFactory(30000);
let agentManager: AgentManager;
let sessionRepository: SqliteSessionRepository;
let jobQueue: JobQueue;
let importCounter = 0;

describe('SessionManager: saves that race with a deletion', () => {
  beforeEach(async () => {
    await closeDatabase();
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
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

  async function createManager(
    options: Partial<Parameters<typeof SessionManager.create>[0]> = {},
  ) {
    const module = (await import(`../session-manager.js?v=deletion-saves-${++importCounter}`)) as typeof import('../session-manager.js');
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
        mapping: () => ({ name: 'test-repo', path: '/test/repo' }),
        getWorktreeIndexNumber: async () => 5,
      }),
      embeddedAgentManager: {
        getEmbeddedAgent: (id: string) => (id === EMBEDDED_DEF.id ? EMBEDDED_DEF : undefined),
      },
      ...options,
    });
  }

  type Manager = Awaited<ReturnType<typeof createManager>>;

  function createSession(manager: Manager, embedded = false) {
    return manager.createSession({
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: 'feature',
      ...(embedded ? { embeddedAgentId: EMBEDDED_DEF.id } : { agentId: 'claude-code' }),
    });
  }

  function workerOfType(session: Session, type: Session['workers'][number]['type']) {
    const worker = session.workers.find((w) => w.type === type);
    if (!worker) throw new Error(`no ${type} worker`);
    return worker;
  }

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  /** Holds back the first save that matches until released, so it commits after whatever is saved meanwhile. */
  function holdSave(match: (persisted: PersistedSession) => boolean) {
    const save = sessionRepository.save.bind(sessionRepository);
    const held = gate();
    const released = gate();
    let used = false;
    sessionRepository.save = async (persisted, executor) => {
      if (!used && match(persisted)) {
        used = true;
        held.open();
        await released.opened;
      }
      return save(persisted, executor);
    };
    return { held: held.opened, release: released.open };
  }

  const sessionRow = (sessionId: string) =>
    getDatabase().selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();

  const workerRows = (sessionId: string) =>
    getDatabase().selectFrom('workers').selectAll().where('session_id', '=', sessionId).execute();

  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 100));

  async function expectNoRows(sessionId: string) {
    expect(await sessionRow(sessionId)).toBeUndefined();
    expect(await workerRows(sessionId)).toEqual([]);
  }

  /** Holds `setMcpServerPermissions` in its permission write, after it has taken the session object. */
  async function createManagerWithHeldPermissionWrite() {
    const held = gate();
    const released = gate();
    const manager = await createManager({
      mcpServerPermissionRepository: {
        listByScope: async () => [],
        upsert: async () => {
          held.open();
          await released.opened;
          // The row the real repository returns is not read by this path.
          return {} as never;
        },
      },
    });
    const session = await createSession(manager, true);
    const worker = workerOfType(session, 'embedded-agent');
    const write = () =>
      manager
        .setMcpServerPermissions(session.id, worker.id, [{ name: 'a', hash: 'h', decision: 'allow' }], 'test-user-id')
        .catch((error: unknown) => error);
    return { manager, session, write, held: held.opened, release: released.open };
  }

  // Fails on f53ece98: the write succeeded and put the session row and both worker rows back.
  it('refuses a write that resumes after the deletion completed, and the row stays deleted', async () => {
    const { manager, session, write, held, release } = await createManagerWithHeldPermissionWrite();
    const writing = write();
    await held;

    expect(await manager.deleteSession(session.id)).toBe(true);
    release();

    expect(await writing).toBeInstanceOf(SessionDeletingError);
    await expectNoRows(session.id);
  });

  // Fails on f53ece98: the sync reported success and recreated the rows. The
  // git-diff update is held by hand; the real one settles within microtasks.
  it('refuses a live branch sync that resumes after the deletion completed', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const released = gate();
    const updateDiffs = spyOn(WorkerLifecycleManager.prototype, 'updateGitDiffWorkersAfterBranchRename')
      .mockImplementation(() => released.opened);
    try {
      const syncing = manager.syncBranchFromGit(session.id, 'other').catch((error: unknown) => error);

      expect(await manager.deleteSession(session.id)).toBe(true);
      released.open();

      expect(await syncing).toBeInstanceOf(SessionDeletingError);
      expect(updateDiffs).toHaveBeenCalledWith(session.id);
      await expectNoRows(session.id);
    } finally {
      updateDiffs.mockRestore();
    }
  });

  // Fails on f53ece98: the deletion finished while the save was held, and the
  // save then recreated the rows.
  //
  // A save issued before the row delete can really commit after it: the SQLite
  // connection mutex is not first-in, first-out, so a lock requested in the tick
  // the holder releases it overtakes a queued one. That order cannot be forced
  // through the manager, so the save is held by hand before it reaches the DB.
  //
  // Reach: removing the wait from `sealWhenIdle` while keeping the seal fails
  // this test (on its final row check too), no other deletion test here, the
  // gate's 'takes the snapshot only after every save...', and four tests of
  // session-manager-pause-saves: 'also waits for a save that starts while it is
  // waiting', 'commits the pause save last at every offset...', 'does not bring
  // back a worker whose removal is in flight...' and 'waits for a save that is
  // in flight when it reaches its snapshot...'.
  it('waits for a save in flight before deleting the row', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    const held = holdSave(() => true);
    const renaming = manager.renameWorker(session.id, worker.id, 'renamed');
    await held.held;
    // The deletion's last awaited cleanup before it leaves the map and removes the row.
    const cleanupReached = gate();
    manager.setConditionalWakeupCleanupCallback(async () => cleanupReached.open());

    let settled = false;
    const deleting = manager.deleteSession(session.id).finally(() => {
      settled = true;
    });
    await cleanupReached.opened;
    await tick();
    expect(settled).toBe(false);
    expect(await sessionRow(session.id)).toBeDefined();

    held.release();
    await renaming;
    expect(await deleting).toBe(true);
    await expectNoRows(session.id);
  });

  // Fails on f53ece98: the write issued during the deletion was accepted. The
  // rename after the rollback is what fails if the rollback does not unseal.
  // Reach: removing the unseal on rollback fails this test only.
  it('refuses writes while the row is being deleted, and accepts them again after a rollback', async () => {
    const { manager, session, write, held, release } = await createManagerWithHeldPermissionWrite();
    const writing = write();
    await held;

    const remove = sessionRepository.delete.bind(sessionRepository);
    sessionRepository.delete = async () => {
      sessionRepository.delete = remove;
      // Not awaited for its result: an accepted save would queue behind this transaction.
      release();
      await tick();
      throw new Error('delete failed');
    };

    await expect(manager.deleteSession(session.id)).rejects.toThrow('delete failed');
    expect(await writing).toBeInstanceOf(SessionDeletingError);

    const worker = workerOfType(session, 'embedded-agent');
    expect(await manager.renameWorker(session.id, worker.id, 'renamed')).not.toBeNull();
    expect((await workerRows(session.id)).find((w) => w.id === worker.id)?.name).toBe('renamed');
  });

  // Fails on f53ece98: the request succeeded and recreated the rows. The PTY is
  // spawned and in `session.workers` before the held step, so the deletion's
  // kill loop reaches it.
  it('refuses a worker creation that resumes after the deletion, with its PTY already killed', async () => {
    const workerOutputFileManager = new WorkerOutputFileManager();
    const manager = await createManager({ workerOutputFileManager });
    const session = await createSession(manager);
    const initialize = workerOutputFileManager.initializeWorkerOutput.bind(workerOutputFileManager);
    const held = gate();
    const released = gate();
    workerOutputFileManager.initializeWorkerOutput = async (...args) => {
      held.open();
      await released.opened;
      return initialize(...args);
    };
    const creating = manager.createWorker(session.id, { type: 'terminal' }).catch((error: unknown) => error);
    await held.opened;
    const spawned = ptyFactory.instances.at(-1)!;
    expect(spawned.killed).toBe(false);

    expect(await manager.deleteSession(session.id)).toBe(true);
    expect(spawned.killed).toBe(true);
    released.open();

    expect(await creating).toBeInstanceOf(SessionDeletingError);
    await expectNoRows(session.id);
  });

  // Fails on f53ece98: the removal succeeded and recreated the session row.
  it('refuses a worker removal that resumes after the deletion', async () => {
    const interSessionMessageService = new InterSessionMessageService();
    const manager = await createManager({ interSessionMessageService });
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    const held = gate();
    const released = gate();
    interSessionMessageService.deleteWorkerMessages = async () => {
      held.open();
      await released.opened;
    };
    const removing = manager.deleteWorker(session.id, worker.id).catch((error: unknown) => error);
    await held.opened;

    expect(await manager.deleteSession(session.id)).toBe(true);
    released.open();

    expect(await removing).toBeInstanceOf(SessionDeletingError);
    await expectNoRows(session.id);
  });

  // Fails on 982c5348: the deletion rejected, restored the session and unsealed
  // it, so the held write put the deleted rows back.
  it('keeps the deletion when the deleted-session callback throws', async () => {
    const { manager, session, write, held, release } = await createManagerWithHeldPermissionWrite();
    manager.setSessionLifecycleCallbacks({
      onSessionDeleted: () => {
        throw new Error('broadcast failed');
      },
    } as Partial<SessionLifecycleCallbacks> as SessionLifecycleCallbacks);
    const writing = write();
    await held;

    expect(await manager.deleteSession(session.id)).toBe(true);
    expect(manager.getSession(session.id)).toBeUndefined();
    release();

    expect(await writing).toBeInstanceOf(SessionDeletingError);
    await expectNoRows(session.id);
  });

  // Fails on 982c5348, the same way, and the callback was never reached.
  it('keeps the deletion, and still reports it, when discarding held notifications throws', async () => {
    const discard = spyOn(EmbeddedAgentWorkerService.prototype, 'discardHeldNotificationsForSession')
      .mockImplementation(() => {
        throw new Error('discard failed');
      });
    try {
      const { manager, session, write, held, release } = await createManagerWithHeldPermissionWrite();
      const reported: string[] = [];
      manager.setSessionLifecycleCallbacks({
        onSessionDeleted: (id: string) => {
          reported.push(id);
        },
      } as Partial<SessionLifecycleCallbacks> as SessionLifecycleCallbacks);
      const writing = write();
      await held;

      expect(await manager.deleteSession(session.id)).toBe(true);
      expect(discard).toHaveBeenCalledWith(session.id);
      expect(reported).toEqual([session.id]);
      expect(manager.getSession(session.id)).toBeUndefined();
      release();

      expect(await writing).toBeInstanceOf(SessionDeletingError);
      await expectNoRows(session.id);
    } finally {
      discard.mockRestore();
    }
  });
});
