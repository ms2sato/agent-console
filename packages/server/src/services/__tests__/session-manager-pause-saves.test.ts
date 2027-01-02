/**
 * Topic-split test for `SessionManager`: saves of a session that race with its
 * pause (Issue #2460). Uses the SQLite session repository, because the order in
 * which saves commit is the thing under test.
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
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
import { SingleUserMode } from '../user-mode.js';
import { AnnotationService } from '../annotation-service.js';
import { InterSessionMessageService } from '../inter-session-message-service.js';
import { McpTokenRegistry } from '../../mcp/mcp-auth.js';
import { SessionPausingError } from '../../lib/errors.js';
import type { ExecuteHookCommand, SessionManager } from '../session-manager.js';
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

describe('SessionManager: saves that race with a pause', () => {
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
    pauseCommand?: ExecuteHookCommand,
    options: Partial<Parameters<typeof SessionManager.create>[0]> = {},
  ) {
    const module = (await import(`../session-manager.js?v=pause-saves-${++importCounter}`)) as typeof import('../session-manager.js');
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
        mapping: () => ({ name: 'test-repo', path: '/test/repo', ...(pauseCommand ? { pauseCommand: 'stop' } : {}) }),
        getWorktreeIndexNumber: async () => 5,
      }),
      ...(pauseCommand ? { executeHookCommand: pauseCommand } : {}),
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

  /** Runs `write` right after the pause issued its own save: snapshot taken, pause not yet returned. */
  function writeAfterSnapshot(write: () => Promise<unknown>) {
    const save = sessionRepository.save.bind(sessionRepository);
    let outcome: Promise<unknown> | undefined;
    sessionRepository.save = (persisted, executor) => {
      const saving = save(persisted, executor);
      if (persisted.pausedAt && !outcome) outcome = write().catch((error: unknown) => error);
      return saving;
    };
    return () => outcome;
  }

  async function expectPausedRow(sessionId: string) {
    const row = await sessionRow(sessionId);
    expect(row.server_pid).toBeNull();
    expect(row.paused_at).not.toBeNull();
  }

  const workerRow = async (sessionId: string, workerId: string) => {
    const row = (await workerRows(sessionId)).find((w) => w.id === workerId);
    if (!row) throw new Error('worker row is missing');
    return row;
  };

  const sessionRow = (sessionId: string) =>
    getDatabase().selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirstOrThrow();

  const workerRows = (sessionId: string) =>
    getDatabase().selectFrom('workers').selectAll().where('session_id', '=', sessionId).execute();

  // Failed on unmodified main (9c309d2b): the rename succeeded, and the row held
  // this server's pid, no `paused_at` and the new name.
  it('refuses a rename issued after the pause took its snapshot', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const worker = session.workers.find((w) => w.type === 'agent')!;
    const onSessionUpdated = mock((_session: Session) => {});
    manager.setSessionLifecycleCallbacks({ onSessionUpdated });

    const save = sessionRepository.save.bind(sessionRepository);
    let renaming: Promise<unknown> | undefined;
    sessionRepository.save = (persisted: PersistedSession, executor) => {
      const saving = save(persisted, executor);
      if (persisted.pausedAt && !renaming) {
        renaming = manager.renameWorker(session.id, worker.id, 'renamed').catch((error: unknown) => error);
      }
      return saving;
    };

    expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);
    const renameOutcome = await renaming;

    const row = await sessionRow(session.id);
    expect(row.server_pid).toBeNull();
    expect(row.paused_at).not.toBeNull();
    expect((await workerRows(session.id)).find((w) => w.id === worker.id)?.name).toBe(worker.name);
    expect(renameOutcome).toBeInstanceOf(SessionPausingError);
    // The pause's managed stops broadcast; none of them carries the refused name.
    const names = onSessionUpdated.mock.calls.flatMap(([updated]) => updated.workers.map((w) => w.name));
    expect(names).not.toContain('renamed');
  });

  // Failed on unmodified main (9c309d2b): the removal reported success and its
  // cleanup job was pending, but the pause's save had put the worker row back.
  it('does not bring back a worker whose removal is in flight when the pause takes its snapshot', async () => {
    let releaseRemoval!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    // The removal is released from a timer, so everything the pause does in
    // microtasks after its command (up to asking for the connection the removal
    // holds) happens first.
    const manager = await createManager(async () => {
      setTimeout(releaseRemoval, 0);
      return { success: true };
    });
    const session = await createSession(manager);
    const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Shell' }))!;

    let removalEntered!: () => void;
    const inTransaction = new Promise<void>((resolve) => {
      removalEntered = resolve;
    });
    const enqueue = jobQueue.enqueue.bind(jobQueue);
    jobQueue.enqueue = async (...args: Parameters<typeof enqueue>) => {
      const id = await enqueue(...args);
      removalEntered();
      await gate;
      return id;
    };

    const removal = manager.deleteWorker(session.id, terminal.id);
    await inTransaction;
    expect((await manager.pauseSession(session.id, 'user')).paused).toBe(true);

    expect(await removal).toBe(true);
    const cleanupJobs = await getDatabase().selectFrom('jobs').selectAll().execute();
    expect(cleanupJobs.filter((job) => job.payload.includes(terminal.id))).toHaveLength(1);
    expect((await workerRows(session.id)).map((w) => w.id)).not.toContain(terminal.id);
    const row = await sessionRow(session.id);
    expect(row.server_pid).toBeNull();
    expect(row.paused_at).not.toBeNull();
  });

  // Failed on unmodified main (9c309d2b): the call succeeded and the row
  // looked active and held the new model.
  it('refuses embedded agent parameters written after the pause took its snapshot', async () => {
    const manager = await createManager();
    const session = await createSession(manager, true);
    const worker = workerOfType(session, 'embedded-agent');
    const outcome = writeAfterSnapshot(() =>
      manager.setEmbeddedAgentParameters(session.id, worker.id, { model: 'other-model' }),
    );

    await manager.pauseSession(session.id, 'user');

    expect(await outcome()).toBeInstanceOf(SessionPausingError);
    await expectPausedRow(session.id);
    expect((await workerRow(session.id, worker.id)).model).toBeNull();
  });

  // Passes on unmodified main (9c309d2b): the writer's entry check already
  // refuses it, and nothing is awaited between that check and its save. This
  // pins that the behaviour is preserved.
  it('refuses terminal agent parameters written after the pause took its snapshot', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    const outcome = writeAfterSnapshot(() =>
      manager.setTerminalAgentParameters(session.id, worker.id, { model: 'other-model' }),
    );

    await manager.pauseSession(session.id, 'user');

    expect(await outcome()).toBeInstanceOf(SessionPausingError);
    await expectPausedRow(session.id);
    expect((await workerRow(session.id, worker.id)).model).toBeNull();
  });

  /** A manager whose worker deletion can be seen to destroy, or not, what it destroys. */
  async function deletionWitness(pauseCommand: ExecuteHookCommand) {
    const annotationService = new AnnotationService();
    const interSessionMessageService = new InterSessionMessageService();
    const clearAnnotations = spyOn(annotationService, 'clearAnnotations');
    const realDeleteMessages = interSessionMessageService.deleteWorkerMessages.bind(interSessionMessageService);
    const deleteMessages = spyOn(interSessionMessageService, 'deleteWorkerMessages');
    const manager = await createManager(pauseCommand, { annotationService, interSessionMessageService });
    const session = await createSession(manager);
    const terminal = (await manager.createWorker(session.id, { type: 'terminal', name: 'Shell' }))!;
    const killSpies = ptyFactory.instances.map((pty) => spyOn(pty, 'kill'));
    const kills = () => killSpies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    return { manager, session, terminal, kills, clearAnnotations, deleteMessages, realDeleteMessages };
  }

  async function expectWorkerKeptWithoutCleanupJob(sessionId: string, workerId: string) {
    await expectPausedRow(sessionId);
    expect((await workerRows(sessionId)).map((w) => w.id)).toContain(workerId);
    const jobs = await getDatabase().selectFrom('jobs').selectAll().execute();
    expect(jobs.filter((job) => job.payload.includes(workerId))).toEqual([]);
  }

  // Failed on unmodified main (9c309d2b) and on bd6fa4d2: the delete cleared the annotations and message files
  // and removed the worker from the paused row. The kill-count assertion cannot
  // fail there: the pause kills every PTY before it runs its command, so a
  // delete issued from the command has none left to kill.
  it('refuses a worker delete issued during the pause command, destroying nothing', async () => {
    let duringCommand: () => Promise<void> = async () => {};
    const witness = await deletionWitness(async () => {
      await duringCommand();
      return { success: true };
    });
    const { manager, session, terminal } = witness;
    let outcome: unknown;
    let killsByDelete = -1;
    duringCommand = async () => {
      const before = witness.kills();
      outcome = await manager.deleteWorker(session.id, terminal.id).catch((error: unknown) => error);
      killsByDelete = witness.kills() - before;
    };

    await manager.pauseSession(session.id, 'user');

    expect(outcome).toBeInstanceOf(SessionPausingError);
    expect(killsByDelete).toBe(0);
    expect(witness.clearAnnotations).not.toHaveBeenCalled();
    expect(witness.deleteMessages).not.toHaveBeenCalled();
    await expectWorkerKeptWithoutCleanupJob(session.id, terminal.id);
  });

  // The recorded limit: a delete that passed its entry check before the pause
  // has destroyed the annotations and message files when it is refused. The
  // removal itself must still be refused. Failed on unmodified main (9c309d2b):
  // the removal went through over the paused row.
  it('refuses the removal of a delete that reaches it after the pause took its snapshot, leaving no cleanup job', async () => {
    const witness = await deletionWitness(async () => ({ success: true }));
    const { manager, session, terminal } = witness;
    const entered = gate();
    const released = gate();
    witness.deleteMessages.mockImplementation(async (...args) => {
      entered.open();
      await released.opened;
      await witness.realDeleteMessages(...args);
    });
    const outcome = manager.deleteWorker(session.id, terminal.id).catch((error: unknown) => error);
    await entered.opened;

    await manager.pauseSession(session.id, 'user');
    released.open();

    expect(await outcome).toBeInstanceOf(SessionPausingError);
    expect(witness.clearAnnotations).toHaveBeenCalledWith(terminal.id);
    await expectWorkerKeptWithoutCleanupJob(session.id, terminal.id);
  });

  /** A writer that takes hold of its session object, then waits before it saves. */
  async function capturedWriter() {
    const upsert = gate();
    const entered = gate();
    const manager = await createManager(undefined, {
      mcpServerPermissionRepository: {
        listByScope: async () => [],
        upsert: async (params) => {
          entered.open();
          await upsert.opened;
          return { ...params, id: 'permission-1', createdAt: new Date().toISOString(), decidedAt: new Date().toISOString() };
        },
      },
    });
    const session = await createSession(manager, true);
    const worker = workerOfType(session, 'embedded-agent');
    const outcome = manager
      .setMcpServerPermissions(session.id, worker.id, [{ name: 'srv', hash: 'h', decision: 'allow' }], 'test-user-id')
      .catch((error: unknown) => error);
    await entered.opened;
    return { manager, session, worker, outcome, release: upsert.open };
  }

  // Failed on unmodified main (9c309d2b): the save went through and the
  // paused row looked active again.
  it('refuses a save of an object captured before the pause, issued after the pause returned', async () => {
    const { manager, session, outcome, release } = await capturedWriter();

    await manager.pauseSession(session.id, 'user');
    release();

    expect(await outcome).toBeInstanceOf(SessionPausingError);
    await expectPausedRow(session.id);
  });

  // Failed on unmodified main (9c309d2b): the old object's save put its own
  // worker name back over the resumed session's row.
  it('refuses the same save after a resume, leaving the resumed row alone', async () => {
    const { manager, session, worker, outcome, release } = await capturedWriter();

    await manager.pauseSession(session.id, 'user');
    await manager.resumeSession(session.id);
    await manager.renameWorker(session.id, worker.id, 'after-resume');
    release();

    expect(await outcome).toBeInstanceOf(SessionPausingError);
    expect((await workerRow(session.id, worker.id)).name).toBe('after-resume');
    expect((await sessionRow(session.id)).server_pid).toBe(process.pid);
  });

  // Passes on unmodified main (9c309d2b): preserved behaviour. It guards
  // against refusing from the start of the pause.
  it('accepts a rename issued during the pause command, and the paused row holds it', async () => {
    let rename: () => Promise<unknown> = async () => {};
    const manager = await createManager(async () => {
      await rename();
      return { success: true };
    });
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    rename = () => manager.renameWorker(session.id, worker.id, 'renamed');

    await manager.pauseSession(session.id, 'user');

    await expectPausedRow(session.id);
    expect((await workerRow(session.id, worker.id)).name).toBe('renamed');
  });

  // Failed on unmodified main (9c309d2b): the pause saved first, and the
  // rename's save then made the paused row look active.
  it('waits for a save that is in flight when it reaches its snapshot, and includes it', async () => {
    let release = () => {};
    const manager = await createManager(async () => {
      setTimeout(release, 0);
      return { success: true };
    });
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    const held = holdSave((persisted) => !persisted.pausedAt);
    release = held.release;

    const renaming = manager.renameWorker(session.id, worker.id, 'renamed');
    await held.held;
    await manager.pauseSession(session.id, 'user');
    await renaming;

    await expectPausedRow(session.id);
    expect((await workerRow(session.id, worker.id)).name).toBe('renamed');
  });

  // Failed on unmodified main (9c309d2b): the pause did not wait, and a held
  // rename's save made the paused row look active.
  it('also waits for a save that starts while it is waiting', async () => {
    let onPauseCommand = () => {};
    const manager = await createManager(async () => {
      onPauseCommand();
      return { success: true };
    });
    const session = await createSession(manager);
    const agent = workerOfType(session, 'agent');
    const diff = workerOfType(session, 'git-diff');
    const first = holdSave((persisted) => !persisted.pausedAt);
    const firstRename = manager.renameWorker(session.id, agent.id, 'first');
    await first.held;
    const second = holdSave((persisted) => !persisted.pausedAt);
    let secondRename: Promise<unknown> = Promise.resolve();
    onPauseCommand = () => {
      setTimeout(() => {
        // Started while the pause waits for the first one.
        secondRename = manager.renameWorker(session.id, diff.id, 'second');
        first.release();
        setTimeout(second.release, 5);
      }, 0);
    };

    await manager.pauseSession(session.id, 'user');
    await firstRename;
    await secondRename;

    await expectPausedRow(session.id);
    expect((await workerRow(session.id, agent.id)).name).toBe('first');
    expect((await workerRow(session.id, diff.id)).name).toBe('second');
  });

  // Failed on unmodified main (9c309d2b): at least one offset let the rename's
  // save commit after the pause's. The SQLite connection mutex is not
  // first-in, first-out, so issue order alone does not decide commit order.
  it('commits the pause save last at every offset after the connection is released', async () => {
    const lost: number[] = [];
    let onPauseCommand: () => Promise<void> = async () => {};
    const manager = await createManager(async () => {
      await onPauseCommand();
      return { success: true };
    });
    for (let offset = 0; offset <= 80; offset++) {
      const session = await createSession(manager);
      const worker = workerOfType(session, 'agent');
      const connection = gate();
      const holder = getDatabase().transaction().execute(async () => {
        await connection.opened;
      });
      for (let i = 0; i < 20; i++) await null;
      const renaming = manager.renameWorker(session.id, worker.id, 'renamed');
      for (let i = 0; i < 20; i++) await null;
      onPauseCommand = async () => {
        connection.open();
        for (let i = 0; i < offset; i++) await null;
      };

      await manager.pauseSession(session.id, 'user');
      await Promise.all([holder, renaming]);

      if ((await sessionRow(session.id)).server_pid !== null) lost.push(offset);
    }
    expect(lost).toEqual([]);
  });

  // Passes on unmodified main (9c309d2b): guards the release of the refusal
  // when the pause's own save fails.
  it('accepts saves again when the pause save fails', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    const worker = workerOfType(session, 'agent');
    const save = sessionRepository.save.bind(sessionRepository);
    sessionRepository.save = async (persisted, executor) => {
      if (persisted.pausedAt) throw new Error('disk full');
      return save(persisted, executor);
    };

    await expect(manager.pauseSession(session.id, 'user')).rejects.toThrow('disk full');
    await manager.renameWorker(session.id, worker.id, 'renamed');

    expect((await workerRow(session.id, worker.id)).name).toBe('renamed');
    expect((await sessionRow(session.id)).server_pid).toBe(process.pid);
  });

  // Both pass on unmodified main (9c309d2b): these paths write the repository
  // directly and are outside the refusal.
  it('keeps a paused row paused across a title edit', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    await manager.pauseSession(session.id, 'user');

    await manager.updateSessionMetadata(session.id, { title: 'new title' });

    await expectPausedRow(session.id);
    expect((await sessionRow(session.id)).title).toBe('new title');
  });

  it('keeps a paused row paused across a branch sync', async () => {
    const manager = await createManager();
    const session = await createSession(manager);
    await manager.pauseSession(session.id, 'user');

    await manager.syncBranchFromGit(session.id, 'other-branch');

    await expectPausedRow(session.id);
    expect((await sessionRow(session.id)).worktree_id).toBe('other-branch');
  });

  // Failed on unmodified main (9c309d2b), which has nothing that counts saves
  // in flight.
  it('holds no in-flight entry for a session after its pause or its deletion', async () => {
    const manager = await createManager();
    const paused = await createSession(manager);
    await manager.pauseSession(paused.id, 'user');
    expect(manager.hasSessionSaveEntry(paused.id)).toBe(false);

    const deleted = await createSession(manager);
    const worker = workerOfType(deleted, 'agent');
    const held = holdSave(() => true);
    const renaming = manager.renameWorker(deleted.id, worker.id, 'renamed');
    await held.held;
    expect(manager.hasSessionSaveEntry(deleted.id)).toBe(true);

    // The deletion waits for the save in flight, so release it before awaiting.
    const deleting = manager.deleteSession(deleted.id);
    held.release();
    await renaming;
    expect(await deleting).toBe(true);

    expect(manager.hasSessionSaveEntry(deleted.id)).toBe(false);
  });
});
